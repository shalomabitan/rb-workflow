// Deployed only on the existing caller-gated 805 staging Lambda. The production
// handoff is IAM-authenticated and is the sole author of the Slack and Monday pair.
const {createHash, createHmac, timingSafeEqual} = require('node:crypto');
const {DynamoDBClient, TransactWriteItemsCommand, GetItemCommand} = require('@aws-sdk/client-dynamodb');
const {LambdaClient, InvokeCommand} = require('@aws-sdk/client-lambda');
const entry = '+18057931506', destination = '+18449228339';
const allowedFunction = 'arn:aws:lambda:us-west-2:928621976240:function:sls-zoom-workflow-prod-yardSignPilot';
const sid = /^CA[0-9a-f]{32}$/i;
const xml = text => ({statusCode:200, headers:{'content-type':'application/xml'}, body:'<Response>'+text+'</Response>'});
const fallback = () => xml('<Redirect method="POST">https://demo.twilio.com/welcome/voice/</Redirect>');
const deny = () => ({statusCode:403,body:''});
function same(left,right) {
  const a=Buffer.from(left || ''), b=Buffer.from(right || '');
  return a.length>0 && a.length===b.length && timingSafeEqual(a,b);
}
function businessHours(time) {
  const fields = Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',
    weekday:'short',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(time).map(f=>[f.type,f.value]));
  const minutes=Number(fields.hour)*60+Number(fields.minute);
  return ['Sat','Sun'].includes(fields.weekday) ? minutes>=480 && minutes<990 : minutes>=420 && minutes<1140;
}
function makeHandler(env,admit,send,owns,now=Date.now) {
  return async event => {
    if(event.requestContext?.http?.method!=='POST' || env.PILOT_MODE!=='yard-sign' ||
       env.PILOT_NUMBER!==entry || env.PILOT_DESTINATION!==destination || !env.PILOT_KEY) return deny();
    const fields=new URLSearchParams(event.isBase64Encoded?Buffer.from(event.body || '','base64').toString():event.body);
    const get=k=>fields.get(k)||'', id=get('CallSid');
    if(get('AccountSid')!==env.PILOT_ACCOUNT || !sid.test(id))return deny();
    const [,action,token]=String(event.rawPath||'').split('/');
    const legToken=parent=>createHmac('sha256',env.PILOT_KEY).update('yard-sign:'+parent).digest('hex');
    if(action==='voice' && same(token,env.PILOT_KEY) && get('Direction')==='inbound' && get('To')===entry) {
      const caller=get('From'), stamp=now();
      if(!same(createHash('sha256').update(caller).digest('hex'),env.PILOT_CALLER_HASH) || env.PILOT_ENABLED!=='true' ||
         !(stamp>=Date.parse(env.PILOT_START) && stamp<Date.parse(env.PILOT_END)) || !businessHours(stamp)) return fallback();
      if(!await admit(id,caller)) return fallback();
      await send({action:'open',parent:id,caller,entry,destination,at:stamp});
      return xml('<Dial answerOnBridge="true" timeout="60" timeLimit="90" callerId="'+entry+'"><Number statusCallback="/progress/'+
        legToken(id)+'" statusCallbackEvent="initiated" statusCallbackMethod="POST">'+destination+'</Number></Dial><Hangup/>');
    }
    const parent=get('ParentCallSid'), at=Date.parse(get('Timestamp'));
    if(action!=='progress' || !sid.test(parent) || !same(token,legToken(parent)) || get('To')!==destination ||
       get('CallStatus')!=='initiated' || !Number.isFinite(at) || Math.abs(at-now())>300000 || !await owns(parent)) return deny();
    await send({action:'initiated',parent,child:id,entry,destination,at});
    return {statusCode:204,body:''};
  };
}
const db=new DynamoDBClient({}), lambda=new LambdaClient({});
const env=process.env;
const key=id=>({parent:{S:id}});
async function owns(id) {
  const result=await db.send(new GetItemCommand({TableName:env.PILOT_TABLE,Key:key(id),ConsistentRead:true}));
  return result.Item?.test_id?.S===env.PILOT_TEST_ID;
}
async function admit(id,caller) {
  if(!/^yard-sign-[0-9a-f]{32}$/.test(env.PILOT_TEST_ID||''))throw Error('Invalid private session');
  try {
    await db.send(new TransactWriteItemsCommand({TransactItems:[
      {Put:{TableName:env.PILOT_TABLE,Item:{...key(env.PILOT_TEST_ID),call:{S:id}},ConditionExpression:'attribute_not_exists(parent)'}},
      {Put:{TableName:env.PILOT_TABLE,Item:{...key(id),test_id:{S:env.PILOT_TEST_ID},caller:{S:caller}},
        ConditionExpression:'attribute_not_exists(parent)'}}]}));
    return true;
  } catch(error) {
    if(error.name!=='TransactionCanceledException')throw error;
    if(await owns(id))return true;
    const session=await db.send(new GetItemCommand({TableName:env.PILOT_TABLE,Key:key(env.PILOT_TEST_ID),ConsistentRead:true}));
    if(session.Item?.call?.S && session.Item.call.S!==id)return false;
    throw error;
  }
}
async function send(payload) {
  // Admit before dialing. Progress is asynchronous so board latency cannot hold a call.
  const mode=payload.action==='open'?'RequestResponse':'Event';
  const response=await lambda.send(new InvokeCommand({FunctionName:allowedFunction,InvocationType:mode,Payload:Buffer.from(JSON.stringify(payload))}));
  if(response.FunctionError || response.StatusCode!==(mode==='Event'?202:200))throw Error('Private handoff failed');
}
exports.businessHours=businessHours;
exports.makeHandler=makeHandler;
exports.handler=makeHandler(env,admit,send,owns);
