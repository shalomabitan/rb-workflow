import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DynamoDBClient, PutItemCommand, QueryCommand } from '@aws-sdk/client-dynamodb';
import { assertCandidateIsolation, createPrivateCandidate, checkPrivateCandidateTransport, type CandidateSettings } from '../pilot/native-routing/receiver/candidate';
import type { Evidence } from '../pilot/native-routing/receiver/core';
import { testNativeCompanyNumbers } from './helpers/native-delivery';
vi.mock('../src/supabase', () => ({ getSupabaseClient: () => { throw Error('Production database bootstrap forbidden'); } }));
let rows: Map<string, any>;
const s: CandidateSettings = { profile: { accountId: 'private-account', did: '+12092080807', queue: '100008',
  callers: ['+12125550123', '+12125550124'], companyNumbers: testNativeCompanyNumbers.split(','), secret: 'test-only', enabled: true },
  slackToken: 'private-test-slack', slackChannel: 'C0CTXAW51FF', mondayToken: 'private-test-monday', mondayTokenExpiresAt: Date.now() + 3600000,
  mondayBoard: '18444857901', phoneColumn: 'phone', sourceColumn: 'source', didColumn: 'did', privateTargetsVerified: true };
function event(queueRing = false): Evidence {
  return { callId: '7721000000000000000', caller: '+12125550123', did: s.profile.did, queue: s.profile.queue,
    receivedAt: Date.now(), eventAt: Date.now(), rawBody: JSON.stringify({ event: 'phone.callee_ringing', event_ts: Date.now(),
      payload: { account_id: s.profile.accountId, object: { call_id: '7721000000000000000',
        caller: { extension_type: 'pstn', phone_number: '+12125550123' },
        callee: { extension_type: queueRing ? 'callQueue' : 'user', extension_number: queueRing ? '100008' : '2003', phone_number: s.profile.did },
        ...(!queueRing ? { forwarded_by: { extension_type: 'callQueue', extension_number: '100008' } } : {}) } } }) };
}
beforeEach(() => {
  rows = new Map();
  for (const [k,v] of Object.entries({AWS_REGION:'us-west-2',PILOT_TABLE:'rb-native-pilot-isolated',BRIDGE_NOTICE_TABLE:'rb-native-pilot-isolated',PILOT_CANDIDATE_ROUTE:'radius',PILOT_ENABLED:'true',NATIVE_CUSTOMER_QUEUE_EXTENSIONS:'',NATIVE_COMPANY_NUMBERS:'',SUPABASE_URL:'',SUPABASE_SERVICE_KEY:'',MONDAY_API_TOKEN:'',SLACK_BOT_TOKEN:'',ACTION_CALL_BASE_URL:'',ACTION_CALL_SIGNING_KEY:''})) vi.stubEnv(k,v);
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('Unexpected network'); }));
  vi.spyOn(DynamoDBClient.prototype,'send').mockImplementation(async command => {
    if (command instanceof QueryCommand) {
      expect(command.input.TableName).toBe('rb-native-pilot-isolated');
      const values = command.input.ExpressionAttributeValues!;
      const key = (values[':p'] || values[':pk']).S;
      return {Items:[...rows.values()].filter(x=>x.pk.S===key&&(!values[':s']||x.sk.S===values[':s'].S))};
    }
    if (command instanceof PutItemCommand) {
      expect(command.input.TableName).toBe('rb-native-pilot-isolated');
      const item=command.input.Item!,key=item.pk.S+'#'+item.sk.S;
      if ((command.input.ConditionExpression==='attribute_not_exists(pk)'&&rows.has(key))||
          (command.input.ConditionExpression==='attribute_exists(pk)'&&!rows.has(key))) throw Object.assign(Error('conditional'),{name:'ConditionalCheckFailedException'});
      rows.set(key,item); return {};
    }
    throw Error('Unexpected AWS operation');
  });
});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
const sender=()=>vi.fn(async (url:string)=>url.includes('monday.com')?{data:{create_item:{id:'777',created_at:new Date().toISOString()}}}:{ok:true,ts:'123.456'});
it.each([false,true])('executes the fixed processor with real test route identities and durable receipts (queue ring %s)',async queueRing=>{
  const post=sender(),run=createPrivateCandidate(s,post),e=event(queueRing); await run(e);
  expect(post).toHaveBeenCalledTimes(2);
  const monday=post.mock.calls.find(x=>x[0].includes('monday')) as any;
  expect(monday[1]).toBe('Bearer private-test-monday');
  expect(JSON.parse(monday[2].variables.c)).toMatchObject({phone:{phone:e.caller,countryShortName:'US'},source:'Radius',did:e.did});
  expect(JSON.stringify([...rows.values()])).toContain('native-delivery/'+e.callId);
  expect(JSON.parse(rows.get('candidate-call/'+e.callId+'#call').data.S)).toMatchObject({monday_item_id:'777',slack_parent_ts:'123.456',caller_phone_e164:e.caller});
  await run(e); expect(post).toHaveBeenCalledTimes(2);
  rows.delete('candidate-call/'+e.callId+'#call');
  await createPrivateCandidate(s,post)(e); expect(post).toHaveBeenCalledTimes(2);
});
it('keeps Slack independent of a pending Monday response in the private full processor path',async()=>{
  const post=sender(); let release!:(x:any)=>void;
  post.mockImplementation(async(url:string)=>url.includes('monday.com')?new Promise(r=>{release=r}):{ok:true,ts:'123.456'});
  const pending=createPrivateCandidate(s,post)(event());
  await vi.waitFor(()=>expect(post.mock.calls.some(x=>x[0].includes('slack.com'))).toBe(true));
  release({data:{create_item:{id:'777',created_at:new Date().toISOString()}}}); await pending;
});
it.each(['SUPABASE_URL','MONDAY_API_TOKEN','ACTION_CALL_BASE_URL'])('rejects a mounted production capability %s',key=>{
  vi.stubEnv(key,'must-not-be-mounted'); expect(()=>assertCandidateIsolation(s)).toThrow('isolation');
});
it('rejects live board IDs or a non-pilot DID before AWS/provider activity',()=>{
  expect(()=>createPrivateCandidate({...s,mondayBoard:'18393063747'},sender())).toThrow('isolation');
  expect(()=>createPrivateCandidate({...s,profile:{...s.profile,did:'+19093590134'}},sender())).toThrow('isolation');
  expect(DynamoDBClient.prototype.send).not.toHaveBeenCalled();
});
it('rejects injected evidence outside the authorized caller and route',async()=>{
  const post=sender(),run=createPrivateCandidate(s,post); await expect(run({...event(),caller:'+12125550124'})).rejects.toThrow('evidence');
  expect(post).not.toHaveBeenCalled();expect(DynamoDBClient.prototype.send).not.toHaveBeenCalled();
});
it('verifies native-store interoperability without provider calls only while paused',async()=>{
  vi.stubEnv('PILOT_ENABLED','false');const paused={...s,profile:{...s.profile,enabled:false}};
  const result=await checkPrivateCandidateTransport(paused,'11111111-1111-4111-8111-111111111111');
  expect(result).toMatchObject({setupOnly:true,nativeStoreVerified:true,conditionalConflictVerified:true,providersCalled:false});
  await expect(checkPrivateCandidateTransport(s,'22222222-2222-4222-8222-222222222222')).rejects.toThrow('paused');
});
it.each([0, Number.NaN])('rejects an expired or invalid token before ownership or providers (%s)',async expiry=>{
  const post=sender(),run=createPrivateCandidate({...s,mondayTokenExpiresAt:expiry},post);
  await expect(run(event())).rejects.toThrow('not ready');
  expect(post).not.toHaveBeenCalled();expect(DynamoDBClient.prototype.send).not.toHaveBeenCalled();
});
