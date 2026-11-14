"""Exercise the shipping row-cache function without loading model dependencies."""
import ast,sys
from functools import lru_cache
source=ast.parse(open(sys.argv[1]).read());nodes=[n for n in source.body if isinstance(n,ast.FunctionDef) and n.name=='token_row'];assert len(nodes)==1
class IO:
    def __init__(self):self.calls=[];self.short=False
    def pread(self,fd,size,offset):
        self.calls.append((fd,size,offset))
        return bytes([offset%251])*(size-1 if self.short else size)
io=IO();space={'os':io,'weights_fd':7,'lru_cache':lru_cache}
exec(compile(ast.Module(body=nodes,type_ignores=[]),'<row-cache>','exec'),space);row=space['token_row']
a=row(12);b=row(12);assert a==b and len(io.calls)==2
assert io.calls==[(7,384,12*384),(7,96,100663296+12*96)]
assert len(a[0])==384 and len(a[1])==96
for token in range(600):row(token)
assert row.cache_info().currsize==512 and row.cache_info().maxsize==512
before=len(io.calls);row(0);assert len(io.calls)==before+2
io.short=True
for _ in range(2):
    try:row(1000)
    except ValueError as e:assert str(e)=='Truncated token table'
    else:raise AssertionError('Truncated read accepted')
assert len(io.calls)==before+6
print('row layout, bounded reuse/eviction and uncached read failures passed')
