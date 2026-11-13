"""Local CPU-only Gemma embedding worker. No model downloads or remote code."""
import json,sys,time,os,resource
from functools import lru_cache
sys.dont_write_bytecode=True
from pathlib import Path
import numpy as np
import onnxruntime as ort
from compact_tokenizer import CompactTokenizer

root=Path(sys.argv[1]);start=time.perf_counter()
options=ort.SessionOptions();options.intra_op_num_threads=2;options.inter_op_num_threads=1
options.enable_cpu_mem_arena=False;options.enable_mem_pattern=False
session=ort.InferenceSession(str(root/'onnx/core.onnx') if (root/'onnx/core.onnx').is_file() else str(root/'onnx/model_q4.onnx'),sess_options=options,providers=['CPUExecutionProvider'])
compact=(root/'tokenizer.sqlite').is_file()
if compact:
    tokenizer=CompactTokenizer(root/'tokenizer.sqlite')
    # Keep BPE and SQLite caches small; cache misses change I/O cost, not token IDs.
    tokenizer.db.execute('PRAGMA cache_size=-128')
    tokenizer.merge=lru_cache(maxsize=1024)(tokenizer._merge)
else:
    from tokenizers import Tokenizer
    tokenizer=Tokenizer.from_file(str(root/'tokenizer.json'))
    tokenizer.enable_truncation(max_length=256)
setup_ms=1000*(time.perf_counter()-start)
weights_fd=os.open(root/'onnx/model_q4.onnx_data',os.O_RDONLY)
inputs={x.name for x in session.get_inputs()};outputs=[x.name for x in session.get_outputs()]
# Return unused CPU scratch allocations to the OS; model weights remain live.
# macOS malloc.h documents NULL/0 as maximum relief across this process's zones.
import ctypes
try:
    _libc=ctypes.CDLL(None)
    if sys.platform=='darwin':
        _relief=_libc.malloc_zone_pressure_relief
        _relief.argtypes=[ctypes.c_void_p,ctypes.c_size_t];_relief.restype=ctypes.c_size_t
        def release_heap():return _relief(None,0)
    elif sys.platform.startswith('linux'):
        _relief=_libc.malloc_trim;_relief.argtypes=[ctypes.c_size_t];_relief.restype=ctypes.c_int
        def release_heap():return _relief(0)
    else:
        def release_heap():return 0
except AttributeError:
    def release_heap():return 0
release_heap()

def embed_uncached(request):
    texts=request['texts']
    if not isinstance(texts,list) or not 1<=len(texts)<=4 or any(not isinstance(t,str) or not t.strip() or len(t)>8000 for t in texts):raise ValueError('Use 1–4 bounded texts')
    if request['kind'] not in ('query','document','passage'):raise ValueError('Invalid embedding kind')
    prefix='task: search result | query: ' if request['kind']=='query' else ''
    tokens=[tokenizer.encode(prefix+t) if compact else tokenizer.encode(prefix+t).ids for t in texts]
    # Index documents one at a time: padding four long texts multiplies attention scratch RAM.
    if request['kind']=='passage':tokens=[t[:31]+[1] if len(t)>32 else t for t in tokens]
    batches=[[t] for t in tokens] if request['kind'] in ('document','passage') else [tokens]
    collected=[]
    for batch in batches:
        width=32 if request['kind']=='passage' else max(map(len,batch))
        data={'input_ids':np.array([t+[0]*(width-len(t)) for t in batch],dtype=np.int64),'attention_mask':np.array([[1]*len(t)+[0]*(width-len(t)) for t in batch],dtype=np.int64)}
        if 'position_ids' in inputs:data['position_ids']=np.broadcast_to(np.arange(data['input_ids'].shape[1],dtype=np.int64),data['input_ids'].shape)
        if 'token_type_ids' in inputs:data['token_type_ids']=np.zeros_like(data['input_ids'])
        if '/model/embed_tokens/Gather/output_0' in inputs:
            # Read only the requested quantized rows. mmap touched entire VM pages and
            # paid mapping/unmapping costs for every short passage; no persistent row cache.
            ids=data['input_ids']
            packed=np.frombuffer(b''.join(os.pread(weights_fd,384,int(token)*384) for token in ids.flat),dtype=np.uint8).reshape((*ids.shape,384))
            scales=np.frombuffer(b''.join(os.pread(weights_fd,96,100663296+int(token)*96) for token in ids.flat),dtype='<f4').reshape((*ids.shape,24))
            unpacked=np.empty((*packed.shape[:-1],768),dtype=np.float32)
            unpacked[...,0::2]=((packed & 15).astype(np.int8)<<4>>4).astype(np.float32)
            unpacked[...,1::2]=((packed >> 4).astype(np.int8)<<4>>4).astype(np.float32)
            data['/model/embed_tokens/Gather/output_0']=unpacked*np.repeat(scales,32,axis=-1)
        values=session.run(None,data)
        if 'sentence_embedding' in outputs:vectors=values[outputs.index('sentence_embedding')]
        else:
            hidden=values[0];mask=data['attention_mask'].astype(hidden.dtype)
            vectors=(hidden*mask[:,:,None]).sum(1)/np.maximum(mask.sum(1)[:,None],1)
        vectors/=np.maximum(np.linalg.norm(vectors,axis=1,keepdims=True),1e-12)
        collected.extend(vectors.astype(np.float32).tolist())
    vectors=np.asarray(collected,dtype=np.float32)
    if vectors.shape!=(len(texts),768) or not np.isfinite(vectors).all():raise ValueError('Invalid model output')
    return vectors.astype(np.float32)

# Cache only immutable model outputs, never file metadata or search results.
# 64 * 768 * 4 = 192 KiB of vectors; exact text keys are bounded by request limits.
@lru_cache(maxsize=64)
def passage_vector(text):
    return embed_uncached({'kind':'passage','texts':[text]})[0]

def embed(request):
    texts=request['texts']
    if not isinstance(texts,list) or not 1<=len(texts)<=4 or any(not isinstance(t,str) or not t.strip() or len(t)>8000 for t in texts):raise ValueError('Use 1–4 bounded texts')
    if request['kind']=='passage':
        # The adapter supplies <=700 characters. Avoid caching arbitrary large direct inputs.
        return [(passage_vector(t) if len(t)<=700 else embed_uncached({'kind':'passage','texts':[t]})[0]).tolist() for t in texts]
    return embed_uncached(request).tolist()

for line in sys.stdin:
    try:
        if len(line.encode())>2*1024*1024:raise ValueError('Request too large')
        request=json.loads(line)
        vectors=embed(request)
        release_heap()
        reply={'passageCacheHits':passage_vector.cache_info().hits,'id':request['id'],'vectors':vectors,'pid':os.getpid(),'setupMs':setup_ms,'peakRssMiB':resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/1048576}
    except Exception as error:
        reply={'id':locals().get('request',{}).get('id'), 'error':str(error)[:500]}
    print(json.dumps(reply,separators=(',',':')),flush=True)
