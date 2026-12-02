import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { candidates, incomingChannel, PilotRun, privateLine, setReceipt, yardSignNumber } from '../src/yard-sign-store';
import { validateRequest, verifiedArrival } from '../src/yard-sign-pilot';
import { deliverPilot } from '../src/yard-sign-delivery';
import { createMondayItem } from '../src/monday';
import { postSlackMessage, updateSlackMessage } from '../src/slack';
import type { NormalizedEvent } from '../src/types';
const {makeHandler,businessHours}=require('../pilot/yard-sign/relay.cjs');
vi.mock('../src/yard-sign-store',async orig=>({...await orig<typeof import('../src/yard-sign-store')>(),setReceipt:vi.fn()}));
vi.mock('../src/monday',async orig=>({...await orig<typeof import('../src/monday')>(),createMondayItem:vi.fn()}));
vi.mock('../src/slack',async orig=>({...await orig<typeof import('../src/slack')>(),postSlackMessage:vi.fn(),updateSlackMessage:vi.fn()}));

const at=Date.parse('2026-12-02T17:00:00Z'), caller='+12025550101', parent='CA'+'a'.repeat(32),child='CA'+'b'.repeat(32);
const hash=createHash('sha256').update(caller).digest('hex');
const run: PilotRun={id:parent,child,caller,start:at,initiated:at+1000};
const origin={call_id:'1234',direction:'inbound',callee_ext_type:'call_queue',callee_ext_number:'8003',callee_did_number:yardSignNumber,
  caller_did_number:privateLine,start_time:new Date(at+2000).toISOString(),end_time:new Date(at+60000).toISOString()};
describe('private 805 Yard Sign call',()=>{
  beforeEach(()=>{ vi.clearAllMocks(); process.env.SLACK_CHANNEL_ID=incomingChannel; });
  it('admits the authorized phone and forwards the signed dial independently of delivery',async()=>{
    const env={PILOT_MODE:'yard-sign',PILOT_NUMBER:privateLine,PILOT_DESTINATION:yardSignNumber,PILOT_ACCOUNT:'account',
      PILOT_KEY:'fixture',PILOT_CALLER_HASH:hash,PILOT_ENABLED:'true',PILOT_START:new Date(at-1000).toISOString(),PILOT_END:new Date(at+60000).toISOString()};
    const send=vi.fn(), admit=vi.fn(async()=>true);
    const handler=makeHandler(env,admit,send,async(id:string)=>id===parent,()=>at);
    const event=(rawPath:string,fields:Record<string,string>)=>({rawPath,requestContext:{http:{method:'POST'}},
      body:new URLSearchParams({AccountSid:'account',...fields}).toString()});
    const fields={Direction:'inbound',CallSid:parent,To:privateLine,From:caller};
    expect((await handler(event('/voice/fixture',{...fields,From:'+12025550102'}))).body).toContain('demo.twilio.com');
    expect(admit).not.toHaveBeenCalled();
    const response=await handler(event('/voice/fixture',fields));
    expect(send.mock.calls[0][0].action).toBe('open');
    expect(response.body).toContain('callerId="'+privateLine+'"');
    expect(response.body).toContain('>'+yardSignNumber+'</Number>');
    const path=response.body.match(/statusCallback="([^"]+)"/)[1];
    const progress={CallSid:child,ParentCallSid:parent,To:yardSignNumber,CallStatus:'initiated',Timestamp:new Date(at).toUTCString()};
    expect((await handler(event('/progress/wrong',progress))).statusCode).toBe(403);
    expect((await handler(event(path,progress))).statusCode).toBe(204);
    expect(send.mock.calls[1][0]).toMatchObject({action:'initiated',parent,child,destination:yardSignNumber});
  });
  it('follows the queue’s Pacific hours in winter and summer',()=>{
    for(const t of ['2026-12-02T14:59:00Z','2026-12-03T03:00:00Z','2026-12-06T00:30:00Z','2026-07-02T13:59:00Z'])expect(businessHours(Date.parse(t))).toBe(false);
    for(const t of ['2026-12-02T15:00:00Z','2026-12-05T16:00:00Z','2026-07-02T14:00:00Z'])expect(businessHours(Date.parse(t))).toBe(true);
  });
  it('requires an admitted destination and verifies the whole unique Zoom arrival',()=>{
    const req={action:'open' as const,caller,parent,entry:privateLine,destination:yardSignNumber,at};
    validateRequest(req,at,hash);
    expect(()=>validateRequest({...req,caller:privateLine},at,hash)).toThrow();
    expect(()=>validateRequest({...req,destination:privateLine},at,hash)).toThrow();
    expect(()=>validateRequest(req,at+600000,hash)).toThrow();
    const event={caller_phone_e164:privateLine,event_ts_ms:at+44000} as NormalizedEvent;
    expect(candidates(event,[run])).toEqual([run]);
    expect(candidates({...event,caller_phone_e164:caller},[run])).toEqual([]);
    expect(candidates({...event,event_ts_ms:at+3600000},[run])).toEqual([]);
    expect(verifiedArrival(run,[run],[origin,{...origin,callee_ext_number:'8101'}])).toEqual(origin);
    expect(verifiedArrival(run,[run],[{...origin,callee_ext_number:'8101'}])).toBeFalsy();
    expect(verifiedArrival(run,[run],[origin,{...origin,call_id:'4567'}])).toBeFalsy();
    expect(verifiedArrival(run,[run,{...run,id:'CA'+'c'.repeat(32)}],[origin])).toBeFalsy();
  });
  it('creates one Monday item with the original source and edits the one Slack parent',async()=>{
    const row={...run};const data=row as unknown as Record<string,string>;
    vi.mocked(setReceipt).mockImplementation(async(_kind,_id,field,value,claim)=>{if(data[field] && claim)return false;data[field]=value;return true;});
    vi.mocked(postSlackMessage).mockResolvedValue({ok:true,channel:incomingChannel,ts:'1000.000001'});
    vi.mocked(updateSlackMessage).mockResolvedValue({ok:true,channel:incomingChannel,ts:'1000.000001'});
    vi.mocked(createMondayItem).mockResolvedValue('12345');
    await Promise.all([deliverPilot({...row}),deliverPilot({...row})]);
    await deliverPilot({...row});
    expect(postSlackMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(postSlackMessage).mock.calls[0][1].text).toContain('Yard Sign (MAIN)');
    expect(createMondayItem).toHaveBeenCalledTimes(1);
    expect(vi.mocked(createMondayItem).mock.calls[0].slice(1)).toEqual([expect.objectContaining({source:'Yard Sign',numberCalled:privateLine,callerPhone:caller,zoomCallId:''}),parent]);
    expect(updateSlackMessage).toHaveBeenCalledTimes(1);
    expect(vi.mocked(updateSlackMessage).mock.calls[0][3]).toContain('/pulses/12345');
  });
});
