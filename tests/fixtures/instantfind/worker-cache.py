"""Exercise the shipping cache wrapper without loading model weights or dependencies."""
import ast,sys
from functools import lru_cache
source=ast.parse(open(sys.argv[1]).read())
functions=[node for node in source.body if isinstance(node,ast.FunctionDef) and node.name in ('passage_vector','embed')]
assert len(functions)==2
calls=[]
class Vector:
    def __init__(self,text):self.text=text
    def tolist(self):return [len(self.text)]
class Batch:
    def __init__(self,texts):self.rows=[Vector(t) for t in texts]
    def __getitem__(self,index):return self.rows[index]
    def tolist(self):return [v.tolist() for v in self.rows]
def compute(request):
    calls.append(request.copy())
    return Batch(request['texts'])
namespace={'lru_cache':lru_cache,'embed_uncached':compute}
exec(compile(ast.Module(body=functions,type_ignores=[]),'<worker-cache>','exec'),namespace)
embed=namespace['embed'];cache=namespace['passage_vector']
assert embed({'kind':'passage','texts':['same','same']})==[[4],[4]]
assert len(calls)==1 and cache.cache_info().hits==1
for i in range(70):embed({'kind':'passage','texts':[str(i)]})
assert cache.cache_info().currsize==64 and cache.cache_info().maxsize==64
before=len(calls);embed({'kind':'passage','texts':['same']});assert len(calls)==before+1
before=len(calls)
for _ in range(2):embed({'kind':'passage','texts':['x'*701]})
assert len(calls)==before+2
for _ in range(2):embed({'kind':'query','texts':['same']})
assert calls[-1]['kind']=='query'
before=len(calls)
for texts in [[],[''] ,['x']*5,[None],['x'*8001]]:
    try:embed({'kind':'passage','texts':texts})
    except ValueError:pass
    else:raise AssertionError('Invalid input accepted')
assert len(calls)==before
print('bounded cache, eviction, bypass and input checks passed')
