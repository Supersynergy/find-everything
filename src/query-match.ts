import type {ParsedQuery} from './engine';
import {omitted} from './file-filters';

export const smartCase=(text:string)=>/\p{Lu}/u.test(text);
export function wordMatch(haystack:string,needle:string,exact:boolean):boolean {
  let text=haystack.normalize('NFC'),term=needle.normalize('NFC');
  if(!exact){text=text.toLowerCase();term=term.toLowerCase();}
  if(!term)return false;
  const word=/[\p{L}\p{N}\p{M}_]/u;
  for(let at=text.indexOf(term);at>=0;at=text.indexOf(term,at+1)){
    const before=Array.from(text.slice(Math.max(0,at-2),at)).pop()||'';
    const after=Array.from(text.slice(at+term.length,at+term.length+2))[0]||'';
    if(!word.test(before)&&!word.test(after))return true;
  }
  return false;
}
export const namesOnly=(pq:ParsedQuery)=>pq.match==='names'||pq.match==='contents';
export const nameText=(pq:ParsedQuery,term:string)=>namesOnly(pq)&&!term.includes('/');
type Constraint=ParsedQuery['constraints'][number];
// Keep explicit path/type/name filters outside the union. "literal:" and
// unqualified alternation are search text, not metadata filters.
export const unionTextConstraint=(c:Constraint)=>!c.field&&!c.negate&&(
  c.literal!==undefined&&!c.literal.includes('/')||!!c.alternatives?.every(t=>!t.includes('/')));
export function bodyTermGroups(pq:ParsedQuery) {
  const words=pq.fuzzy.map(t=>t.startsWith("'")?[t.slice(1)]:t.split('|').filter(Boolean))
    .map(group=>group.map(text=>({text,exact:pq.matchCase??smartCase(text)})));
  for(const c of pq.constraints)if(c.literal!==undefined&&unionTextConstraint(c))
    words.push([{text:c.literal,exact:pq.matchCase??false}]);
  // A slash denotes an explicit path lookup, never full text.
  return words.length&&words.every(g=>g.length&&g.every(t=>!t.text.includes('/')))?words:[];
}
export function queryMatcher(pq:ParsedQuery):(path:string)=>boolean {
  const constraints=pq.constraints.map(c=>({...c,re:new RegExp(c.pattern,(pq.matchCase===true&&c.literal!==undefined?'':'i')+'u')}));
  const groups=pq.fuzzy.map(t=>t.startsWith("'")?[t.slice(1)]:t.split('|').filter(Boolean));
  const favorites=pq.favorites?new Set(pq.favorites):undefined, bodies=pq.contentCandidates?.length?new Set(pq.contentCandidates):undefined;
  const matches=(text:string,term:string,exact:boolean)=>pq.wholeWord?wordMatch(text,term,exact):exact?text.includes(term):text.toLowerCase().includes(term.toLowerCase());
  return p=>{
    const normalized=p.normalize('NFC'),clean=normalized.replace(/\/$/,''),slash=clean.lastIndexOf('/'),name=clean.slice(slash+1);
    const body=!!bodies?.has(p);
    return (!favorites||favorites.has(p))&&!omitted(p,pq.omit)&&constraints.every(c=>{
      if(body&&unionTextConstraint(c))return true;
      // Children and same-name rows exist only in the prepared lookup.
      if(c.special)return false;
      if(c.field==='folder'&&c.literal!==undefined){
        const clean=normalized.replace(/\/$/,''),parent=clean.slice(0,clean.lastIndexOf('/')+1);
        const target=pq.matchCase===true?parent:parent.toLowerCase(),term=pq.matchCase===true?c.literal:c.literal.toLowerCase();
        return (c.prefix?target.startsWith(term):target.includes(term))!==c.negate;
      }
      if(c.literal!==undefined&&(namesOnly(pq)||pq.wholeWord)){
        const target=c.field==='name'||nameText(pq,c.literal)?name:normalized;
        return matches(target,c.literal,pq.matchCase??false)!==c.negate;
      }
      if(namesOnly(pq)&&c.alternatives)return c.alternatives.some(t=>matches(nameText(pq,t)?name:normalized,t,pq.matchCase??false));
      return c.re.test(normalized)!==c.negate;
    })&&(body||groups.every(g=>g.some(t=>matches(nameText(pq,t)?name:normalized,t,pq.matchCase??smartCase(t)))));
  };
}
