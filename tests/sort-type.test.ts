import {test,expect} from 'bun:test';
import {compareSearchProperties,extensionKey} from '../src/engine';
test('type sort',()=>{
  expect(extensionKey('/a/README')).toBe('');expect(extensionKey('/a/x.TAR.GZ')).toBe('gz');
  const files=['/a/b.zip','/a/c.avif','/a/a.zip','/a/noext','/a/d.bmp'].map(path=>({path}));
  expect(files.slice().sort((x,y)=>compareSearchProperties(x,y,'type')).map(f=>f.path)).toEqual(['/a/noext','/a/c.avif','/a/d.bmp','/a/a.zip','/a/b.zip']);
  expect(files.slice().sort((x,y)=>compareSearchProperties(x,y,'type-desc')).map(f=>f.path)).toEqual(['/a/b.zip','/a/a.zip','/a/d.bmp','/a/c.avif','/a/noext']);
});
