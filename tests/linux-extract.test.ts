import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {officeText} from '../src/linux-extract';

const zipped = (member: string, body: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fe-office-'));
  try {
    fs.mkdirSync(path.join(dir, path.dirname(member)), {recursive: true});
    fs.writeFileSync(path.join(dir, member), body);
    execFileSync('zip', ['-q', '-r', 'doc.zip', member], {cwd: dir});
    return fs.readFileSync(path.join(dir, 'doc.zip'));
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
};
const hasZip = (() => { try { execFileSync('zip', ['-v'], {stdio: 'ignore'}); return true; } catch { return false; } })();

(hasZip ? test : test.skip)('docx and odt body text is read without external converters', async () => {
  const docx = zipped('word/document.xml', '<w:document><w:p><w:r><w:t>quarterly &amp; revenue</w:t></w:r></w:p><w:p><w:t>second</w:t></w:p></w:document>');
  assert.equal((await officeText(docx, 'docx', 1000))!.trim(), 'quarterly & revenue\nsecond');
  const odt = zipped('content.xml', '<office:document-content><text:p>Gr&#252;&#xDF;e aus M&#252;nchen</text:p></office:document-content>');
  assert.equal((await officeText(odt, 'odt', 1000))!.trim(), 'Grüße aus München');
});
