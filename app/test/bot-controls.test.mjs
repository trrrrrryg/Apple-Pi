import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { updateBotProgress, includeBotUsage } from "../renderer/turn-metrics.js";
const electron = 'data:text/javascript,' + encodeURIComponent('export const app={getPath:()=>process.cwd()}; export const safeStorage={}; export const shell={}; export const clipboard={},dialog={},nativeImage={};');
const hook = registerHooks({resolve(s,c,n){return s==="electron"?{shortCircuit:true,url:electron}:n(s,c)}});
const { AgentService } = await import("../main/agent-service.js");
const { registerSessionIpc } = await import("../main/session-ipc.js");
hook.deregister();
for (const mode of ["approve","deny","abort","read-only"]) test("independent Bot "+mode, async () => {
  const events=[];
  const service=new AgentService((channel,value)=>events.push({channel,value}));
  service.executionMode=mode==="read-only"?"read-only":"ask";
  service.botService={ensureLoaded:async()=>{},getBot:async()=>({identifier:"a",meta:{title:"test"}}),getBotChatHistory:async()=>[],appendBotChatMessages:async()=>{}};
  let result;
  const session={agent:{state:{tools:[]},abort(){}},subscribe(){return ()=>{}},dispose(){},async prompt(){
    result=await this.agent.beforeToolCall({toolCall:{name:"write",id:"x"},args:{path:"x"}},new AbortController().signal);
  }};
  service._createIsolatedBotSession=async()=>({session});
  const run=service.promptBot({botId:"a",text:"test"});
  if(mode!=="read-only"){
    for(let i=0;i<100&&!events.some(e=>e.channel==="agent:approvalRequested");i++) await delay(5);
    const req=events.find(e=>e.channel==="agent:approvalRequested")?.value;
    assert.equal(req?.taskId,"bot:a");
    if(mode==="abort") service.abortBot("a");
    else assert.equal(service.resolveToolApproval(req.approvalId,mode==="approve","bot:a").ok,true);
  }
  await run;
  assert.equal(Boolean(result?.block),mode!=="approve");
  assert.equal(service.pendingApprovals.size,0);
});
test("sub Bot usage aggregates unknown and known counts",()=>{
  const turn={}; updateBotProgress(turn,{invocationId:"a",botTitle:"Bot",phase:"done",elapsedMs:1,usage:{totalTokens:4,input:3,output:1}});
  const metrics={tokens:10,inputTokens:7,outputTokens:3}; includeBotUsage(metrics,turn.bots);
  assert.equal(metrics.tokens,14);
  updateBotProgress(turn,{invocationId:"b",botTitle:"Bot 2",phase:"done",elapsedMs:1,usage:null});
  const second={tokens:10};includeBotUsage(second,turn.bots);
  assert.equal(second.partialUsage,true);
});

test("session controls pause at the next request, resume, steer and reject stale tasks", async () => {
  const {installTurnControls}=await import("../main/turn-controls.js");
  const handlers=new Map();
  registerSessionIpc({ipcMain:{handle(){}},handleAgent:(name,fn)=>handlers.set(name,fn)});
  const sent=[];
  const session={agent:{},isStreaming:true,steer:async text=>sent.push(text)};
  const runtime={taskId:"A",status:"running",session};
  installTurnControls(session,runtime);
  const service={getRuntime:()=>runtime};
  const control=(action,text,taskId="A")=>handlers.get("agent:control")(service,{}, {taskId,action,text});
  await assert.rejects(control("pause","","B"));
  assert.equal((await control("pause")).paused,true);
  let fired=false;
  const request=session.agent.transformContext([]).then(()=>{fired=true;});
  await delay(10);
  assert.equal(fired,false);
  await control("steer","  修改方向  ");
  assert.deepEqual(sent,["修改方向"]);
  await control("resume");
  await request;
  assert.equal(fired,true);
  runtime.status="idle";
  await assert.rejects(control("steer","late"));
});

test("parallel Bot events use distinct identifiers and cumulative usage exactly once",async () => {
  const events=[];
  const service=new AgentService((channel,event)=>events.push(event));
  service._createIsolatedBotSession=async()=>{
    let emit;
    return {session:{agent:{state:{tools:[]}},subscribe(fn){emit=fn},async prompt(){
      emit({type:"tool_execution_start",toolName:"read",args:{path:"a.js"}});
      for (let i=0;i<2;i++) emit({type:"message_end",message:{role:"assistant",usage:{input:4,output:3}}});
      emit({type:"message_update",assistantMessageEvent:{type:"text_delta",delta:"OK"}});
    }}};
  };
  const launch=()=>service._runSubBotSession({bot:{identifier:"x",meta:{title:"X"}},task:"read",parentRuntime:{taskId:"A"}});
  await Promise.all([launch(),launch()]);
  const turn={};
  for (const event of events) updateBotProgress(turn,event);
  assert.equal(turn.bots.size,2);
  const metrics={tokens:10};
  includeBotUsage(metrics,turn.bots);
  assert.equal(metrics.tokens,38);
  assert.deepEqual(metrics.bots[0].files,["a.js"]);
});
