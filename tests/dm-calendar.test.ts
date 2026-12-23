import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {calendarStart,dmCutoff,parseQuery} from '../src/engine';

test('dm:today starts at local midnight like Everything; rolling day counts stay rolling',()=>{
  const now=new Date(2026,11,15,21,5);
  assert.equal(calendarStart('today',now),new Date(2026,11,15).getTime());
  assert.equal(calendarStart('yesterday',now),new Date(2026,11,14).getTime());
  assert.equal(calendarStart('thisweek',now),new Date(2026,11,14).getTime(),'weeks start on Monday');
  assert.equal(calendarStart('thismonth',now),new Date(2026,11,1).getTime());
  assert.equal(calendarStart('thisyear',now),new Date(2026,0,1).getTime());
  assert.equal(calendarStart('week',now),undefined);
  const today=parseQuery('dm:today').dmFilter!;
  const midnight=new Date();midnight.setHours(0,0,0,0);
  assert.equal(dmCutoff(today),midnight.getTime(),'a file from last night 23:59 is not "today"');
  const rolling=parseQuery('dm:7d').dmFilter!;
  assert.equal(rolling.since,undefined);
  assert.equal(dmCutoff(rolling,1_000_000_000_000),1_000_000_000_000-7*86_400_000);
});
