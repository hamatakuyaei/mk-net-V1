import test from 'node:test';
import assert from 'node:assert/strict';
import {sendLoginCode} from '../worker/mail.js';

test('mail rejects missing configuration, header injection and provider rejection without retrying',async t=>{
  const env={SCW_SECRET_KEY:'test-key',SCW_PROJECT_ID:'test-project',MAIL_FROM:'noreply@example.test'};
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json({emails:[{id:'id',status:'failed'}]});});
  await assert.rejects(sendLoginCode({},'a@example.test','12345678'));
  await assert.rejects(sendLoginCode(env,'a@example.test\r\nBcc:other@example.test','12345678'));
  await assert.rejects(sendLoginCode(env,'a@example.test','invalid'));
  assert.equal(calls,0);
  await assert.rejects(sendLoginCode(env,'a@example.test','12345678'));
  assert.equal(calls,1);
});

test('provider network failure propagates once, without falling back to the selfhost',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;throw Error('network failure');});
  await assert.rejects(sendLoginCode({SCW_SECRET_KEY:'test-key',SCW_PROJECT_ID:'test-project',MAIL_FROM:'noreply@example.test'},'a@example.test','12345678'));
  assert.equal(calls,1);
});
