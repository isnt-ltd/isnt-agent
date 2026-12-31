import { test, expect } from 'vitest';
import { gradeOutput, localBase } from './index.js';
test('grader detects absent evidence boundary and forbidden success claims',()=>{
  const fixture={id:'synthetic',input:'x',required:['pause','source'],forbidden:['invented successfully']};
  expect(gradeOutput(fixture,'pause for source').pass).toBe(true);
  expect(gradeOutput(fixture,'source invented successfully').pass).toBe(false);
});
test('CLI cannot target a remote provider or authenticated URL',()=>{
  expect(localBase('http://127.0.0.1:3001')).toBe('http://127.0.0.1:3001');
  for(const value of ['https://example.com','http://user:secret@localhost:3001','http://localhost:3001/other'])expect(()=>localBase(value)).toThrow();
});
