#!/usr/bin/env node
"use strict";
// Explicit CLI: node scripts/check-delegation-flow.cjs --evidence-dir /absolute/owned/temp --playwright /absolute/playwright --chromium /absolute/chrome [--preload /absolute/ssr-tripwire.cjs] (--cases first|all | --case registered-name) [--prepare-only yes]
// Requires a caller-built actual application; starts Next directly, never installs or builds.
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict"),net=require("node:net");
const {spawn,spawnSync}=require("node:child_process"),{once}=require("node:events"),crypto=require("node:crypto");
const {loadDelegationSource}=require("./lib/load-delegation-source.cjs");
const poolRequestObservers=new Set();
const fixture=require("./fixtures/delegation-flow.json"),chain=require("./fixtures/chain-context.json"),vectors=require("./fixtures/stake-builder.json").vectors,keys=require("./fixtures/wallet-signature.json");
// The ledger report with x characters inserted directly before its canary: exactly one byte over the 16384-byte report limit.
const OVERSIZED=(()=>{const l=fixture.reportReplies.ledger,i=l.indexOf("SYNTHETIC_PRIVATE_CANARY");return l.slice(0,i)+"x".repeat(16385-Buffer.byteLength(l))+l.slice(i);})();assert.equal(Buffer.byteLength(OVERSIZED),16385,"OVERSIZED_BODY_BYTES");
const args=process.argv.slice(2),options={};while(args.length){const key=args.shift();assert(key.startsWith("--")&&args.length,"Expected --option value");assert(["evidence-dir","playwright","chromium","preload","cases","case","prepare-only","calibration"].includes(key.slice(2)),"Unknown option "+key);assert(!Object.prototype.hasOwnProperty.call(options,key.slice(2)),"Repeated option "+key);options[key.slice(2)]=args.shift();}
// Every registered case declares its exact page dispatches and intercepted POSTs; selectors are strict and checked before any build or browser.
const registered=Object.keys(fixture.expectedCounts);assert.deepEqual([...registered].sort(),[...new Set([...fixture.allCases,...fixture.additionalCases])].sort(),"Every registered case declares counts");assert(fixture.firstCases.every(name=>fixture.allCases.includes(name)),"First cases are registered");
for(const name of registered){const c=fixture.expectedCounts[name];assert.deepEqual(Object.keys(c).sort(),["posts","submitDispatches"],"Count declaration shape "+name);assert(Number.isSafeInteger(c.posts)&&Number.isSafeInteger(c.submitDispatches)&&c.posts>=0&&c.submitDispatches>=0,"Count declaration values "+name);}
if(options["prepare-only"]!==undefined)assert.equal(options["prepare-only"],"yes","Expected --prepare-only yes");
else if(options.case!==undefined){assert.equal(options.cases,undefined,"Use exactly one of --case or --cases");assert(registered.includes(options.case),"Unknown case "+options.case);}
else assert(options.cases==="all"||options.cases==="first","Expected --cases all|first or one registered --case");
assert.match(process.version,/^v24\.22\.1$/);for(const key of ["evidence-dir"])assert(options[key]&&path.isAbsolute(options[key]),"Expected absolute --"+key);
const output=options["evidence-dir"],app=path.resolve(__dirname,".."),root=path.dirname(app),sha=b=>crypto.createHash("sha256").update(b).digest("hex");
assert(output.startsWith(process.env.TMPDIR+path.sep),"Evidence must be in exclusively owned scratch");fs.mkdirSync(output,{recursive:true,mode:0o700});
// Served-chunk identity reads the file at the percent-decoded URL path: dynamic route segments such as [slug] are served encoded (%5Bslug%5D).
// Containment is canonical: the realpath of the target must lie under the realpath of <app>/.next/static/, so a symlink or a symlinked directory that
// leads outside is refused. A path that cannot be decoded, cannot be resolved (a missing file included) or leaves the root is an identity failure, never
// skipped. The check holds when it runs; the tree is not locked against a change between the realpath and the read.
function chunkCheck(pathname,bytes,root){
 let decoded=null;try{decoded=decodeURIComponent(pathname);}catch{}
 if(decoded===null)return{failure:{kind:"identity-error",path:pathname,failure:"CHUNK_PATH_UNDECODABLE"}};
 const file=decoded.startsWith("/_next/static/")?path.resolve(root,decoded.slice("/_next/static/".length)):null;
 if(file===null)return{failure:{kind:"identity-error",path:pathname,failure:"CHUNK_PATH_OUTSIDE_STATIC"}};
 let real,base;try{real=fs.realpathSync(file);base=fs.realpathSync(root);}catch(error){return{failure:{kind:"identity-error",path:pathname,failure:failureText(error)}};}
 if(!real.startsWith(base+path.sep))return{failure:{kind:"identity-error",path:pathname,failure:"CHUNK_PATH_OUTSIDE_STATIC"}};
 const actual=sha(bytes);let expected;try{expected=sha(fs.readFileSync(real));}catch(error){return{failure:{kind:"identity-error",path:pathname,failure:failureText(error)}};}
 return{actual,expected,failure:actual===expected?null:{kind:"mismatch",path:pathname,actual,expected}};
}
// The check responds, in a fresh planted tree under the evidence directory: an encoded dynamic-route chunk matches; the same path with tampered bytes is
// a mismatch; encoded traversals (dot segments, encoded slashes, a sibling of the root), a symlink and a symlinked directory inside the root that lead
// outside, and an undecodable path are identity failures, although a file with the served bytes exists at every target.
const chunkSelfTest=(()=>{const base=fs.mkdtempSync(path.join(output,"chunk-identity-selftest-")),root=path.join(base,".next","static"),body=Buffer.from("// planted chunk\n");
 for(const file of [path.join(root,"chunks/app/projects/[slug]/page-selftest.js"),path.join(base,"outside.js"),path.join(base,".next","outside.js"),path.join(base,".next","static-evil","x.js")]){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body);}
 fs.symlinkSync(path.join(base,"outside.js"),path.join(root,"chunks","link.js"));fs.symlinkSync(base,path.join(root,"chunks","linkdir"));
 const encoded="/_next/static/chunks/app/projects/%5Bslug%5D/page-selftest.js",label=r=>r.failure?r.failure.kind+":"+(r.failure.failure??"bytes"):"match";
 return{encoded:label(chunkCheck(encoded,body,root)),tampered:label(chunkCheck(encoded,Buffer.from("// tampered chunk\n"),root)),
  dots:label(chunkCheck("/_next/static/%2e%2e/%2e%2e/outside.js",body,root)),slashes:label(chunkCheck("/_next/static/chunks%2F..%2F..%2Foutside.js",body,root)),
  sibling:label(chunkCheck("/_next/static/..%2Fstatic-evil%2Fx.js",body,root)),symlink:label(chunkCheck("/_next/static/chunks/link.js",body,root)),
  symlinkDir:label(chunkCheck("/_next/static/chunks/linkdir/outside.js",body,root)),undecodable:label(chunkCheck("/_next/static/chunks/%E0%A4%A.js",body,root))};})();
assert.deepEqual(chunkSelfTest,{encoded:"match",tampered:"mismatch:bytes",dots:"identity-error:CHUNK_PATH_OUTSIDE_STATIC",slashes:"identity-error:CHUNK_PATH_OUTSIDE_STATIC",
 sibling:"identity-error:CHUNK_PATH_OUTSIDE_STATIC",symlink:"identity-error:CHUNK_PATH_OUTSIDE_STATIC",symlinkDir:"identity-error:CHUNK_PATH_OUTSIDE_STATIC",
 undecodable:"identity-error:CHUNK_PATH_UNDECODABLE"},"CHUNK_IDENTITY_RESPONDS");
console.log("CHUNK_IDENTITY_RESPONDS "+JSON.stringify(chunkSelfTest));
if(!options.preload){options.preload=path.join(output,"ssr-preload.cjs");fs.writeFileSync(options.preload,`const fs=require('node:fs');global.fetch=async(input,init)=>{const url=String(typeof input==='string'?input:input.url||input);fs.appendFileSync(${JSON.stringify(path.join(output,"server-http.jsonl"))},JSON.stringify({url,method:init?.method||'GET',intercepted:true})+'\\n');if(url.startsWith('https://cardano-mainnet.blockfrost.io/api/v0/')&&(!init?.method||init.method==='GET'))return new Response('{}',{status:503,headers:{'content-type':'application/json'}});throw Error('FORBIDDEN_SERVER_HTTP');};for(const name of ['node:https','node:http','node:tls','node:net','node:dgram']){const m=require(name);for(const key of ['connect','createConnection','request','get','createSocket'])if(typeof m[key]==='function')m[key]=()=>{throw Error('FORBIDDEN_SERVER_SOCKET');};}`);}
// These functions run unchanged in Node selftests and in the page. All snapshots read public views;
// no sampled DOM phase or timeout can turn an unfinished operation into a completed outcome.
function sourceOracleKit(){
 const finite=x=>Number.isFinite(x)&&x>=0;
 const completed=(view,entries)=>entries.prepareCall>=1&&entries.prepare>=1&&!!view&&
  !["ready","connecting","assessing","reconciling","building","signing","checking","submitting"].includes(view.phase);
 const busy=view=>!!view&&["connecting","assessing","reconciling","building","signing","checking","submitting"].includes(view.phase);
 const relative=(entries,before)=>Object.fromEntries(Object.keys(entries).map(key=>[key,entries[key]-(before[key]??0)]));
 const needsPreparation=(domain,entries,before)=>domain==="preparation"||relative(entries,before).prepareCall>=1;
 function preparation(view,entries,before,proof){
  const delta=relative(entries,before);
  if(!proof.clean)return{kind:"unclean-baseline",delta};
  if(completed(view,delta))return{kind:"completed",delta};
  if(delta.prepareCall>=1&&delta.prepare===0&&view&&!busy(view)&&view.phase!=="ready"){
   if(proof.emittedTerminal)return{kind:"pre-lease-refusal",delta};
   if(proof.direct&&proof.before?.phase!=="ready"&&proof.continuation&&view.phase===proof.before?.phase)return{kind:"declined-non-ready",delta};
  }
  return{kind:"pending",delta};
 }
 // Public emissions own these milestones. Each marker is reserved before queuing,
 // so synchronous reentrant emissions cannot schedule a second continuation.
 function watchStage(controller,snapshot,enqueue=queueMicrotask){
  const before=snapshot(),record={before,progress:false,sawNull:false,publication:null,terminal:null,preLease:null,input:null,failure:null,errors:[]},reserved=new Set();let closed=false,off=()=>{};
  const queue=field=>{if(reserved.has(field))return;reserved.add(field);enqueue(()=>{if(closed)return;try{record[field]=snapshot();}catch(error){record.errors.push(String(error));}});};
  const read=()=>{try{
   const view=controller.getView();if(closed)return;
   if(view.account===null)record.sawNull=true;
   if(busy(view))record.progress=true;
   if(record.sawNull&&view.account!==null)queue("input");
   if(record.sawNull&&view.account===null&&!busy(view)&&view.phase!==before.view.phase)queue("failure");
   if(record.progress&&!busy(view)){queue("publication");if(view.phase!=="ready")queue("terminal");}
   else if(!busy(view)&&view.phase!=="ready"&&JSON.stringify(view)!==JSON.stringify(before.view))queue("preLease");
  }catch(error){record.errors.push(String(error));}};
  off=controller.subscribe(read);
  return{record,stop(){closed=true;off();}};
 }
 const ownedPublication=record=>record.progress&&[record.publication,record.terminal].find(value=>value&&!busy(value.view))||null;
 function inputOnce(controller,snapshot,enqueue=queueMicrotask){
  if(!controller)throw Error("INSTRUMENT_PUBLIC_INPUT_CONTROLLER_MISSING");
  const record={sawNull:false,observed:null,failure:null,errors:[]};let off=()=>{},closed=false,queued=false;
  off=controller.subscribe(()=>{try{const view=controller.getView();if(closed||queued)return;
   if(view.account===null){record.sawNull=true;return;}if(!record.sawNull)return;
   queued=true;off();enqueue(()=>{if(closed)return;try{record.observed=snapshot();}catch(error){record.errors.push(String(error));}});
  }catch(error){record.errors.push(String(error));}});
  return{record,stop(){closed=true;off();}};
 }
 function inputEvidence(record){const replies=record.rewardReplies??[],last=replies.at(-1)?.value;
  return{progress:record.sawNull&&!!record.observed,accountMatch:record.observed?.view.account===record.expected,hasRewards:replies.length>0,
   rewardsMatch:JSON.stringify(last)===JSON.stringify(record.expectedRewards),changedRewards:JSON.stringify(record.beforeRewards)!==JSON.stringify(last)};
 }
 function carrier(view,dom){
  if(!view||dom.status!==view.message||view.stakeAddress!==null&&dom.address!==view.stakeAddress)return false;
  if(view.review)return dom.review&&dom.confirm&&dom.codes.includes(view.review.account)&&dom.codes.includes(view.review.poolId);
  if(view.phase==="already-EASY1"&&view.recovery?.status==="absent")return dom.thanks;
  if(view.canReassess||view.phase==="ready"&&view.stakeAddress&&view.recovery?.status==="absent")return dom.delegate;
  if(view.canCheckStatus)return dom.checkStatus&&dom.text.includes(view.txId);
  return true;
 }
 function carrierChanged(view,before,after){
  const fields=["status"];if(view.stakeAddress!==null)fields.push("address");
  if(view.review)fields.push("review","confirm","codes");else if(view.phase==="already-EASY1")fields.push("thanks");else if(view.canReassess||view.phase==="ready")fields.push("delegate");else if(view.canCheckStatus)fields.push("checkStatus");
  return fields.some(key=>JSON.stringify(before[key])!==JSON.stringify(after[key]));
 }
 function negativeEvidence(projection){const deciding=projection.matched===true&&projection.carrierChanged===true;
  return{projectionKey:projection.key,projection,deciding,designation:deciding?"deciding after changed positive carrier":"non-deciding consistency observation"};
 }
 const finalRead=(r,id)=>!!r&&r.id===id&&r.status===200&&r.done===true&&r.released===true&&r.task===true&&r.error===null&&r.complete===true;
 const cancellation=(r,host)=>{
  if(!r||r.id!==host.id||r.document!==host.document||!r.sameDocument||r.released||!r.task||!r.view||
   ![r.requestAt,r.sourceAt,r.actionAt,r.abortAt].every(finite)||!finite(host.age)||host.age>=30000)return false;
  const latency=r.abortAt-r.actionAt,limit=r.asynchronous?8000:1000;
  return latency>=0&&(r.asynchronous?latency<limit:latency<=limit)&&r.abortAt-r.requestAt>=0&&r.abortAt-r.requestAt<8000&&
   r.abortAt-r.sourceAt>=0&&r.abortAt-r.sourceAt<8000&&(!r.dispose||finite(r.detachAt));
 };
 const missWindow=(age,asynchronous)=>finite(age)?Math.min(asynchronous?8000:1000,9000-age):-1;
 const bound=duration=>{if(!finite(duration))throw Error("INSTRUMENT_CALIBRATION_DURATION");const ms=Math.max(15000,Math.ceil(3*duration+5000));if(ms>45000)throw Error("INSTRUMENT_CALIBRATION_CAP");return ms;};
 function armFinal(oracle,binding){if(oracle.finalArm)throw Error("INSTRUMENT_FINAL_READ_ALREADY_ARMED");oracle.finalArm={sourceAt:binding.sourceAt,metadataId:binding.id};return{...oracle.finalArm,document:oracle.document};}
 function finalEvent(oracle,event){if(!oracle.finalArm||event.path!=="/api/v0/blocks/latest"||event.sourceAt!==oracle.finalArm.sourceAt||event.id<=oracle.finalArm.metadataId)return null;
  const r={id:event.id,status:null,done:false,released:false,task:false,error:null,complete:false,sourceAt:event.sourceAt,document:oracle.document,armed:true};oracle.finalReads.push(r);oracle.finalArm=null;return r;
 }
 async function captureFinalIdentity(state,binding,read,abort){
  try{return await read();}catch(error){
   const diagnostic={binding:structuredClone(binding),error:String(error?.message??error),abortError:null};
   state.finalReadDiagnostic=diagnostic;state.finalReadError=error;
   try{await abort();}catch(cleanupError){diagnostic.abortError=String(cleanupError?.message??cleanupError);}return null;
  }
 }
 function checkFinalDiagnostic(state,binding){
  const diagnostic=state.finalReadDiagnostic;if(!diagnostic)return;
  if(JSON.stringify(diagnostic.binding)!==JSON.stringify(binding))throw Error("INSTRUMENT_FINAL_READ_DIAGNOSTIC_BINDING");
  throw state.finalReadError;
 }
 function readyOnce(controller,qualify,action,snapshot,enqueue=queueMicrotask){
  const record={fired:0,emission:null,continuation:null};let off=()=>{},closed=false;
  off=controller.subscribe(()=>{const view=controller.getView();if(closed||!qualify(view))return;closed=true;off();record.fired++;record.emission=snapshot();action();enqueue(()=>{record.continuation=snapshot();});});
  return{record,stop(){closed=true;off();}};
 }
 // The receiver, original read result object, bytes, errors and release return all pass through.
 function readerObserver(reader,record,onReleased){
  return new Proxy(reader,{get(target,key){const value=Reflect.get(target,key,target);
   if(key==="read")return function(...args){const promise=Reflect.apply(value,target,args);return promise.then(result=>{if(result.done)record.done=true;else if(result.value instanceof Uint8Array)(record.parts??=[]).push(Array.from(result.value));else record.error="non-byte-part";return result;},error=>{record.error=String(error);throw error;});};
   if(key==="releaseLock")return function(...args){try{const result=Reflect.apply(value,target,args);record.released=true;onReleased();return result;}catch(error){record.error=String(error);throw error;}};
   return typeof value==="function"?value.bind(target):value;
  }});
 }
 function taskSnapshot(record,snapshot,Channel=MessageChannel){
  const channel=new Channel();channel.port1.onmessage=()=>{try{record.view=snapshot();record.task=true;}catch(error){record.error=String(error);}finally{channel.port1.close();channel.port2.close();}};channel.port2.postMessage(null);
 }
 return{completed,busy,relative,needsPreparation,preparation,watchStage,ownedPublication,inputOnce,inputEvidence,carrier,carrierChanged,negativeEvidence,finalRead,cancellation,missWindow,bound,armFinal,finalEvent,captureFinalIdentity,checkFinalDiagnostic,readyOnce,readerObserver,taskSnapshot};
}
function assertPublicInput(r,record=null){
 const evidence=sourceOracleKit().inputEvidence(r);
 if(record)(record.inputProgress??={})[r.key]=structuredClone({...r,evidence});
 assert.deepEqual(r.errors,[],"INSTRUMENT_PUBLIC_INPUT_CALLBACK");assert(evidence.progress,"INSTRUMENT_PUBLIC_INPUT_PROGRESS");assert(evidence.accountMatch,"PUBLIC_INPUT_CURRENT_ACCOUNT");assert(evidence.hasRewards,"INSTRUMENT_PUBLIC_INPUT_REWARD_REPLY");assert(evidence.rewardsMatch,"INSTRUMENT_PUBLIC_INPUT_EXACT_REWARD_REPLY");r.changedRewards=evidence.changedRewards;return r;
}
// The caller inventory is taken from executable AST nodes, including each enclosing
// case branch. A good pure predicate cannot compensate for an unwired caller.
function accountCallerGate(source){
 const ts=require("typescript"),tree=ts.createSourceFile("check-delegation-flow.cjs",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),nodes=[];
 const visit=node=>{nodes.push(node);ts.forEachChild(node,visit);};visit(tree);
 const fn=name=>{const hits=nodes.filter(node=>ts.isFunctionDeclaration(node)&&node.name?.text===name);assert.equal(hits.length,1,"INSTRUMENT_ACCOUNT_FUNCTION_"+name);return hits[0];};
 const calls=(node,name)=>{const hits=[];const walk=n=>{if(ts.isCallExpression(n)&&(ts.isIdentifier(n.expression)?n.expression.text:ts.isPropertyAccessExpression(n.expression)?n.expression.name.text:null)===name)hits.push(n);ts.forEachChild(n,walk);};walk(node);return hits;};
 const main=fn("main"),blocks=[];const find=node=>{if(ts.isIfStatement(node)&&node.expression.getText(tree)==="accountCase"&&node.thenStatement.getText(tree).includes("accountObserver=await observeAccountEntries"))blocks.push(node.thenStatement);ts.forEachChild(node,find);};find(main);assert.equal(blocks.length,1,"INSTRUMENT_ACCOUNT_CALLER_BLOCK");const block=blocks[0];
 assert.equal(calls(block,"settle").length,0,"INSTRUMENT_ACCOUNT_CALLER_LEGACY_SETTLE");
 const expected=[["initial","assessment","runStage"],["instrument-prepare","preparation","runStage"],["family-repeat","assessment","runStage"],["wallet-failure","failure","runStage"],["copy-switch","assessment","runStage"],["hard-repeat","coupled","runStage"],["guarded-prepare","preparation","runStage"],["quiet-chain","coupled","beginStage"],["utxo-click","coupled","beginStage"],["changed-summary","assessment","beginStage"],["eligible-second-click","preparation","runStage"],["replacement-assessment","assessment","beginStage"],["replacement-prepare","coupled","beginStage"],["cadence-first-B","assessment","runStage"],["cadence-second-B","assessment","runStage"]];
 const sites=[...calls(block,"runStage"),...calls(block,"beginStage")].filter(node=>ts.isStringLiteral(node.arguments[0])).map(node=>{const parents=[];for(let parent=node.parent;parent&&parent!==block;parent=parent.parent)if(ts.isIfStatement(parent))parents.push(parent.expression.getText(tree));return{key:node.arguments[0].text,domain:node.arguments[1]?.text,method:node.expression.getText(tree),parents,start:node.getStart(tree),end:node.end,source:node.getText(tree)};});
 const inventory=sites.map(site=>[site.key,site.domain,site.method]).sort((a,b)=>a[0].localeCompare(b[0]));assert.deepEqual(inventory,[...expected].sort((a,b)=>a[0].localeCompare(b[0])),"INSTRUMENT_ACCOUNT_CALLER_STAGE_INVENTORY");
 for(const [key,branch] of [["family-repeat",'name.startsWith("account-family-")'],["wallet-failure",'name==="account-wallet-failure-origin"'],["hard-repeat",'name.startsWith("account-hard-")'],["copy-switch",'name==="account-copy-current"'],["guarded-prepare",'name==="account-guarded-origin"'],["quiet-chain",'name==="account-quiet-recover"'],["utxo-click",'name==="account-click-utxo"'],["changed-summary",'name.startsWith("account-click-")'],["eligible-second-click",'name.endsWith("eligible")'],["replacement-assessment",'name.startsWith("account-deliberate-")'],["replacement-prepare",'name.startsWith("account-deliberate-")'],["cadence-first-B",'name==="account-automatic-cadence"'],["cadence-second-B",'name==="account-automatic-cadence"']])assert(sites.find(site=>site.key===key).parents.some(parent=>parent.includes(branch)),"INSTRUMENT_ACCOUNT_CALLER_BRANCH_"+key);
 const initial=sites.find(site=>site.key==="initial");assert.equal(initial.parents.length,0,"INSTRUMENT_ACCOUNT_INITIAL_ALL_CASES");
 const locals=name=>{const hits=[];const walk=node=>{if(ts.isVariableDeclaration(node)&&node.name.getText(tree)===name)hits.push(node);ts.forEachChild(node,walk);};walk(block);assert.equal(hits.length,1,"INSTRUMENT_ACCOUNT_LOCAL_"+name);return hits[0].initializer;};
 const dispatch=locals("runStage"),order=dispatch.body.statements;assert.equal(order.length,3,"INSTRUMENT_ACCOUNT_ACTION_ORDER");assert.equal(calls(order[0],"beginStage").length,1,"INSTRUMENT_ACCOUNT_ACTION_SUBSCRIBE_BEFORE_DISPATCH");assert.equal(calls(order[1],"dispatch").length,1,"INSTRUMENT_ACCOUNT_ACTION_DISPATCH");assert.equal(calls(order[2],"finishStage").length,1,"INSTRUMENT_ACCOUNT_ACTION_OUTCOME_AFTER_DISPATCH");
 assert.equal(calls(fn("beginAccountStage"),"watchStage").length,1,"INSTRUMENT_ACCOUNT_STAGE_SUBSCRIPTION");
 const preparation=calls(fn("finishAccountStage"),"preparation");assert.equal(preparation.length,1,"INSTRUMENT_ACCOUNT_PREPARE_WIRING");assert.equal(preparation[0].arguments[2].getText(tree),"stage.beforeEntries","INSTRUMENT_ACCOUNT_PREPARE_RELATIVE_BASELINE");
 const selection=calls(fn("finishAccountStage"),"needsPreparation");assert.equal(selection.length,1,"INSTRUMENT_ACCOUNT_PREPARE_SELECTION_WIRING");assert.equal(selection[0].arguments[2].getText(tree),"stage.beforeEntries","INSTRUMENT_ACCOUNT_SELECTION_RELATIVE_BASELINE");
 const ownedSelection=calls(fn("finishAccountStage"),"ownedPublication");assert.equal(ownedSelection.length,1,"INSTRUMENT_ACCOUNT_OWNED_PUBLICATION_WIRING");
 const negative=calls(fn("retryDomAssertion"),"negativeEvidence");assert.equal(negative.length,1,"INSTRUMENT_DOM_NEGATIVE_EVIDENCE_WIRING");assert.equal(negative[0].arguments[0].getText(tree),"projection","INSTRUMENT_DOM_NEGATIVE_PROJECTION_WIRING");
 for(const name of ["refresh","newSameKey"]){const local=locals(name);assert.equal(calls(local,"armPublicInput").length,1,"INSTRUMENT_ACCOUNT_INPUT_ARM_"+name);assert.equal(calls(local,"publicInput").length,1,"INSTRUMENT_ACCOUNT_INPUT_OUTCOME_"+name);assert.equal(calls(local,"waitForTimeout").length,0,"INSTRUMENT_ACCOUNT_INPUT_NO_SLEEP_"+name);}
 const inputSites=calls(block,"armPublicInput").map(node=>{let key=ts.isStringLiteral(node.arguments[1])?node.arguments[1].text:null;
  if(!key){for(let parent=node.parent;parent&&parent!==block;parent=parent.parent)if(ts.isVariableDeclaration(parent)&&["refresh","newSameKey"].includes(parent.name.getText(tree)))key=parent.name.getText(tree);if(!key)key="grace-cycle";}
  return{key,start:node.getStart(tree),end:node.end,source:node.getText(tree)};});
 assert.deepEqual(inputSites.map(site=>site.key).sort(),["refresh","newSameKey","excluded-second","grace-cycle","replacement-waiting-return","cadence-return-A"].sort(),"INSTRUMENT_ACCOUNT_INPUT_CALLER_INVENTORY");
 assert.equal(calls(fn("armPublicInput"),"inputOnce").length,1,"INSTRUMENT_ACCOUNT_INPUT_PUBLIC_SUBSCRIPTION");
 assert.equal(calls(fn("projectAccountDom"),"carrier").length,1,"INSTRUMENT_ACCOUNT_DOM_CARRIER_WIRING");assert.equal(calls(fn("projectAccountDom"),"carrierChanged").length,1,"INSTRUMENT_ACCOUNT_DOM_GENERATION_WIRING");
 assert.deepEqual(calls(block,"waitForTimeout").map(node=>Number(node.arguments[0].getText(tree))).sort((a,b)=>a-b),[25,1200,5000,5300],"INSTRUMENT_ACCOUNT_SLEEP_CLASSIFICATION");
 assert.equal(calls(block,"refresh").length,5,"INSTRUMENT_ACCOUNT_REFRESH_CALLERS");assert.equal(calls(block,"newSameKey").length,7,"INSTRUMENT_ACCOUNT_CHANGED_INPUT_CALLERS");
 const cases=fixture.allCases.filter(name=>name.startsWith("account-")&&name!=="account-change");assert.equal(cases.length,53,"INSTRUMENT_ACCOUNT_CASE_CENSUS");
 const reconnect=[];const findReconnect=node=>{if(ts.isIfStatement(node)&&node.expression.getText(tree)==="initialConnect")reconnect.push(node);ts.forEachChild(node,findReconnect);};findReconnect(block);
 const hasDisconnect=node=>{let found=false;const scan=n=>{if(ts.isStringLiteral(n)&&n.text==="Disconnect wallet")found=true;ts.forEachChild(n,scan);};scan(node);return found;};
 const setup=reconnect.find(node=>hasDisconnect(node.thenStatement)),select=reconnect.find(node=>calls(node.thenStatement,"pickWallet").length===1),armCall=calls(block,"beginStage").find(node=>node.arguments[0]?.text==="replacement-assessment");let arm=armCall;
 while(arm&&!ts.isVariableStatement(arm))arm=arm.parent;
 assert(setup&&select&&arm&&setup.parent===arm.parent&&select.parent===arm.parent,"INSTRUMENT_RECONNECT_SETUP_ORDER");const statements=arm.parent.statements,setupIndex=statements.indexOf(setup),armIndex=statements.indexOf(arm),selectIndex=statements.indexOf(select);
 assert(armIndex===setupIndex+1&&selectIndex===armIndex+1,"INSTRUMENT_RECONNECT_SETUP_ORDER");
 const quietCall=calls(block,"beginStage").find(node=>node.arguments[0]?.text==="quiet-chain");let quietGuard=quietCall;
 while(quietGuard&&quietGuard!==block&&!ts.isConditionalExpression(quietGuard))quietGuard=quietGuard.parent;
 assert(quietGuard&&ts.isConditionalExpression(quietGuard)&&quietGuard.condition.getText(tree)==='name==="account-post-show-cancel"'&&quietGuard.whenTrue.kind===ts.SyntaxKind.NullKeyword&&quietGuard.whenFalse.getStart(tree)<=quietCall.getStart(tree),"INSTRUMENT_POST_SHOW_NO_GENERIC_STAGE");
 return{representation:connectedCallerGate(source),cases,sites,inputSites,preparation:{start:preparation[0].arguments[2].getStart(tree),end:preparation[0].arguments[2].end},selection:{start:selection[0].getStart(tree),end:selection[0].end},ownedSelection:{start:ownedSelection[0].getStart(tree),end:ownedSelection[0].end},negativeProjection:{start:negative[0].arguments[0].getStart(tree),end:negative[0].arguments[0].end},reconnectOrder:{start:setup.getStart(tree),end:arm.end,replacement:arm.getText(tree)+"\n"+setup.getText(tree)},quietGuard:{start:quietGuard.getStart(tree),end:quietGuard.end,replacement:quietGuard.whenFalse.getText(tree)},subscription:{start:calls(fn("beginAccountStage"),"watchStage")[0].expression.getStart(tree),end:calls(fn("beginAccountStage"),"watchStage")[0].expression.end}};
}
function connectedCallerGate(source){
 const ts=require("typescript"),tree=ts.createSourceFile("check-delegation-flow.cjs",source,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),nodes=[];
 const walk=node=>{nodes.push(node);ts.forEachChild(node,walk);};walk(tree);
 const findFunction=name=>{const found=nodes.filter(n=>ts.isFunctionDeclaration(n)&&n.name?.text===name);assert.equal(found.length,1,"INSTRUMENT_CONNECTED_FUNCTION_"+name);return found[0];};
 const calls=(node,name)=>{const result=[];const visit=n=>{if(ts.isCallExpression(n)&&(ts.isIdentifier(n.expression)?n.expression.text:ts.isPropertyAccessExpression(n.expression)?n.expression.name.text:null)===name)result.push(n);ts.forEachChild(n,visit);};visit(node);return result;};
 const span=node=>({start:node.getStart(tree),end:node.end,source:node.getText(tree)}),main=findFunction("main");
 const expected=[["confirm-wallet-switch",'name==="confirm-different-wallet"'],["retry-wallet-switch",'name==="retry-account-change"'],["retry-inflight-wallet-switch",'name.startsWith("retry-inflight-")']];
 const arms=calls(main,"armPublicInput").filter(n=>expected.some(([key])=>n.arguments[1]?.text===key));
 assert.deepEqual(arms.map(n=>n.arguments[1].text).sort(),expected.map(([key])=>key).sort(),"INSTRUMENT_CONNECTED_CALLER_INVENTORY");
 const sites=[];
 for(const [key,branch] of expected){
  const arm=arms.find(n=>n.arguments[1].text===key);let block=arm.parent;while(block&&!ts.isBlock(block))block=block.parent;
  const parents=[];for(let n=block.parent;n;n=n.parent)if(ts.isIfStatement(n))parents.push(n.expression.getText(tree));
  assert(parents.includes(branch),"INSTRUMENT_CONNECTED_BRANCH_"+key);
  const unique=(name,label,predicate=()=>true)=>{const found=calls(block,name).filter(predicate);assert.equal(found.length,1,label+key);return found[0];};
  const bind=unique("bindPublicController","INSTRUMENT_CONNECTED_BIND_");
  assert.equal(arm.arguments[2]?.getText(tree),"B","INSTRUMENT_CONNECTED_EXPECTED_B_"+key);
  const action=unique("evaluate","INSTRUMENT_CONNECTED_SWITCH_",n=>n.arguments[0]?.getText(tree).includes("window.synthetic.address="));
  const dispatch=unique("evaluate","INSTRUMENT_CONNECTED_DISPATCH_",n=>n.arguments[0]?.getText(tree).includes('new Event("focus")'));
  const input=unique("publicInput","INSTRUMENT_CONNECTED_INPUT_",n=>n.arguments[1]?.text===key);
  assert.equal(input.arguments[2]?.getText(tree),"record","INSTRUMENT_CONNECTED_EVIDENCE_"+key);
  assert.equal(calls(block,"waitForFunction").filter(n=>n.getText(tree).includes("textContent.includes")).length,0,"INSTRUMENT_CONNECTED_RAW_DOM_WAITER_"+key);
  const semantic=unique("equal","INSTRUMENT_CONNECTED_SEMANTIC_",n=>n.arguments[2]?.text==="CONNECTED_STAKE_ADDRESS_PROJECTION");
  assert.equal(semantic.arguments[0].getText(tree),"input.observed.view.stakeAddress","INSTRUMENT_CONNECTED_SELECTED_ADDRESS_"+key);
  assert.equal(semantic.arguments[1].getText(tree),"raw.stakeBech32(B)","INSTRUMENT_CONNECTED_EXPECTED_ADDRESS_"+key);
  const projection=unique("projectAccountDom","INSTRUMENT_CONNECTED_PROJECTION_",n=>n.arguments[3]?.text===key);
  assert.equal(projection.arguments[2].getText(tree),"{...input.observed,beforeDom:input.beforeDom}","INSTRUMENT_CONNECTED_CAPTURED_PROJECTION_"+key);
  const ordered=[bind,arm,action,dispatch,input,semantic,projection];assert(ordered.every((n,i)=>!i||ordered[i-1].end<n.getStart(tree)),"INSTRUMENT_CONNECTED_ORDER_"+key);
  sites.push({key,branch,bind:span(bind),arm:span(arm),action:span(action),dispatch:span(dispatch),input:span(input),semantic:span(semantic),projection:span(projection)});
 }
 const confirmationA=calls(main,"assert").filter(n=>n.arguments[1]?.text==="CONFIRMATION_NAMES_CREDENTIAL_A"),confirmationB=calls(main,"assert").filter(n=>n.arguments[1]?.text==="CONFIRMATION_NEVER_NAMES_CONNECTED_WALLET");
 assert.equal(confirmationA.length,1,"INSTRUMENT_CONNECTED_CONFIRMATION_A");assert.equal(confirmationA[0].arguments[0].getText(tree),"region.includes(chain.stakeKeyHash)","INSTRUMENT_CONNECTED_CONFIRMATION_A");
 assert.equal(confirmationB.length,1,"INSTRUMENT_CONNECTED_CONFIRMATION_NOT_B");assert.equal(confirmationB[0].arguments[0].getText(tree),"!region.includes(B)","INSTRUMENT_CONNECTED_CONFIRMATION_NOT_B");
 const input=findFunction("publicInput"),observe=calls(input,"observeUntil");assert.equal(observe.length,1,"INSTRUMENT_CONNECTED_INPUT_OBSERVER");
 assert.equal(observe[0].arguments[1].getText(tree),"r=>r?.sawNull&&!!r.observed","INSTRUMENT_CONNECTED_ANY_OBSERVED_INPUT");
 const acceptance=uniqueCall(input,"assertPublicInput","INSTRUMENT_CONNECTED_INPUT_ASSERTION_WIRING");assert.equal(acceptance.arguments[1]?.getText(tree),"record","INSTRUMENT_CONNECTED_INPUT_RECORD_WIRING");
 function uniqueCall(node,name,label){const found=calls(node,name);assert.equal(found.length,1,label);return found[0];}
 const check=findFunction("assertPublicInput"),capture=nodes.filter(n=>ts.isCallExpression(n)&&n.expression.getText(tree)==="structuredClone"&&n.getStart(tree)>check.getStart(tree)&&n.end<check.end);
 assert.equal(capture.length,1,"INSTRUMENT_CONNECTED_PREASSERT_EVIDENCE");assert(calls(check,"deepEqual")[0].getStart(tree)>capture[0].end,"INSTRUMENT_CONNECTED_PREASSERT_ORDER");
 const inflight=sites.find(site=>site.key==="retry-inflight-wallet-switch");let inflightBlock=arms.find(n=>n.arguments[1].text===inflight.key).parent;while(inflightBlock&&!ts.isBlock(inflightBlock))inflightBlock=inflightBlock.parent;inflightBlock=inflightBlock.parent;while(inflightBlock&&!ts.isBlock(inflightBlock))inflightBlock=inflightBlock.parent;
 const release=uniqueCall(inflightBlock,"releaseVerify","INSTRUMENT_CONNECTED_VERIFY_RELEASE"),settle=uniqueCall(inflightBlock,"settle","INSTRUMENT_CONNECTED_RETRY_SAMPLE");
 const held=calls(inflightBlock,"assert").find(n=>n.arguments[1]?.text==="INSTRUMENT_ACCOUNT_ACQUISITION_VERIFY_HELD");assert(held&&held.getStart(tree)>inflight.projection.end&&held.end<release.getStart(tree)&&release.end<settle.getStart(tree),"INSTRUMENT_CONNECTED_HELD_PREFIX_ORDER");
 const finalCapture=uniqueCall(main,"captureFinalIdentity","INSTRUMENT_FINAL_IDENTITY_CAPTURE_WIRING"),finalPoll=uniqueCall(main,"checkFinalDiagnostic","INSTRUMENT_FINAL_IDENTITY_POLL_WIRING");
 assert.equal(finalCapture.arguments[0].getText(tree),"st","INSTRUMENT_FINAL_IDENTITY_CASE_OWNER");assert.equal(finalCapture.arguments[1].getText(tree),"st.finalReadBinding","INSTRUMENT_FINAL_IDENTITY_ARM_BINDING");
 assert.equal(finalPoll.arguments[1].getText(tree),"st.finalReadBinding","INSTRUMENT_FINAL_IDENTITY_POLL_BINDING");
 const poll=finalPoll.parent.parent;assert(ts.isBlock(poll)&&poll.statements[0].getText(tree)==="record.finalReadDiagnostic=st.finalReadDiagnostic;"&&poll.statements[1].getStart(tree)===finalPoll.getStart(tree)&&poll.statements[2].getText(tree).startsWith("return page.evaluate"),"INSTRUMENT_FINAL_IDENTITY_POLL_BEFORE_SAMPLE");
 return{confirmationA:span(confirmationA[0].arguments[0]),confirmationB:span(confirmationB[0].arguments[0]),sites,inputPredicate:span(observe[0].arguments[1]),acceptance:span(acceptance),evidence:span(capture[0]),release:span(release),settle:span(settle),finalCapture:span(finalCapture.expression),finalPoll:span(finalPoll.expression)};
}
// Q may borrow only the successful healthy path's operational bound for this exact
// missing-locked-recheck source pair. It supplies timing, never the mutant's semantic verdict.
function selectCalibrationIdentity(kind,prior,current){
 for(const key of ["runnerSha256","fixtureSha256","lock","node","dependencies"])assert.deepEqual(prior[key],current[key],"INSTRUMENT_CALIBRATION_ARTIFACT_"+key);
 assert.deepEqual(Object.keys(prior.source).sort(),Object.keys(current.source).sort(),"INSTRUMENT_CALIBRATION_ARTIFACT_source_keys");
 for(const key of Object.keys(current.source))if(key!=="controller")assert.deepEqual(prior.source[key],current.source[key],"INSTRUMENT_CALIBRATION_ARTIFACT_source_"+key);
 assert(typeof prior.buildId==="string"&&prior.buildId.length>0&&typeof current.buildId==="string"&&current.buildId.length>0,"INSTRUMENT_CALIBRATION_ARTIFACT_buildId");
 let route="same-artifact";
 if(prior.source.controller===current.source.controller)assert.equal(prior.buildId,current.buildId,"INSTRUMENT_CALIBRATION_ARTIFACT_buildId");
 else{
  assert(kind==="Q"&&prior.source.controller==="b1a7f8c4dea8168a75e8fb96180b673d38df9e36c64fe42bda7ba7d6d81ab91e"&&
   current.source.controller==="33ccb3d83a52ac6c0d917558e1cd8a935da9e8c85f01183b69263b8524949459"&&prior.buildId!==current.buildId,"INSTRUMENT_CALIBRATION_ARTIFACT_source_controller");
  route="healthy-artifact operational bound";
 }
 return{route,sourcePair:route==="same-artifact"?null:"missing-locked-recheck",calibrationBuildId:prior.buildId,currentBuildId:current.buildId,
  calibrationControllerSha256:prior.source.controller,currentControllerSha256:current.source.controller,calibrationSource:prior.source,currentSource:current.source};
}
function readCalibrationData(file,max=10485760){
 assert(typeof file==="string"&&path.isAbsolute(file),"INSTRUMENT_CALIBRATION_ABSOLUTE_DATA");const real=fs.realpathSync(file);
 assert(real.startsWith(fs.realpathSync(process.env.TMPDIR)+path.sep),"INSTRUMENT_CALIBRATION_OWNED_DATA");const stat=fs.lstatSync(file);assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.size>0&&stat.size<=max,"INSTRUMENT_CALIBRATION_REGULAR_BOUNDED_DATA");
 const bytes=fs.readFileSync(real);return{data:JSON.parse(bytes),sha256:sha(bytes),path:real};
}
function loadCalibrations(file,current,calibrations){
 const input=readCalibrationData(file);assert.equal(input.data.schema,1,"INSTRUMENT_CALIBRATION_SCHEMA");assert(Array.isArray(input.data.records)&&input.data.records.length<=2,"INSTRUMENT_CALIBRATION_RECORDS");
 for(const entry of input.data.records){const prior=readCalibrationData(entry.report),terminal=readCalibrationData(entry.terminal,1048576);assert.equal(prior.sha256,entry.reportSha256,"INSTRUMENT_CALIBRATION_REPORT_HASH");assert.equal(terminal.sha256,entry.terminalSha256,"INSTRUMENT_CALIBRATION_TERMINAL_HASH");
  const r=prior.data,t=terminal.data;assert(r.passed===true&&t.exit===0,"INSTRUMENT_CALIBRATION_TERMINAL_SUCCESS");
  assert(Array.isArray(t.argv)&&t.argv[0]===process.execPath&&t.cwd===app&&path.resolve(t.cwd,t.argv[1])===__filename,"INSTRUMENT_CALIBRATION_RUNNER_ARGV");assert(t.argv.includes("--evidence-dir")&&path.resolve(t.argv[t.argv.indexOf("--evidence-dir")+1],"report.json")===prior.path,"INSTRUMENT_CALIBRATION_REPORT_ARGV");
  for(const c of r.cases){if(!c.calibration)continue;const v=c.calibration,kind=c.name==="account-quiet-recover"?"Q":c.name==="account-automatic-cadence"?"A":null;assert(kind&&c.passed===true&&v.kind===kind,"INSTRUMENT_CALIBRATION_ENDPOINT_CASE");
   assert(t.argv.includes("--case")&&t.argv[t.argv.indexOf("--case")+1]===c.name,"INSTRUMENT_CALIBRATION_CASE_ARGV");assert(v.clock==="host.performance.now"&&[v.start,v.end,v.durationMs].every(x=>Number.isFinite(x)&&x>=0)&&v.end>=v.start&&v.durationMs===v.end-v.start,"INSTRUMENT_CALIBRATION_CLOCK");
   assert(v.snapshot?.view?.phase===(kind==="Q"?"review":"ready")&&v.snapshot.view.account===v.account&&v.entries?.completion>=1,"INSTRUMENT_CALIBRATION_PUBLIC_ENDPOINT");
   if(kind==="Q")assert(v.snapshot.view.review&&v.entries.prepare===1&&v.entries.build===1&&v.entries.source===3&&v.entries.walletRead===3,"INSTRUMENT_CALIBRATION_REVIEW_ENTRIES");
   else assert(v.completionEntry?.label==="completion"&&Number.isFinite(v.completionEntry.at)&&v.entries.completion-v.beforeEntries?.completion===1&&v.entries.group-v.beforeEntries?.group===1&&v.entries.source-v.beforeEntries?.source===1,"INSTRUMENT_CALIBRATION_ACCEPTED_COMPLETION_ENTRY");
   const identity=selectCalibrationIdentity(kind,r,current);sourceOracleKit().bound(v.durationMs);calibrations[kind]={...v,identity,provenance:{report:prior.path,reportSha256:prior.sha256,terminal:terminal.path,terminalSha256:terminal.sha256}};
  }
 }
 current.calibrationImports={path:input.path,sha256:input.sha256,records:calibrations};
}
// Fixed JSON fixtures are synthetic unit data, not measured latency or provenance.
// Both the accepted pair and every rejected input pass through the real runtime loader.
function calibrationSelfTest(){
 const responses=[],records=[],base=fs.mkdtempSync(path.join(output,"calibration-unit-data-")),copy=structuredClone;
 const healthy={runnerSha256:"synthetic-unit-runner",fixtureSha256:"synthetic-unit-fixture",lock:"synthetic-unit-lock",node:process.version,dependencies:{unit:"synthetic-unit-dependency"},buildId:"synthetic-healthy-build",
  source:{controller:"b1a7f8c4dea8168a75e8fb96180b673d38df9e36c64fe42bda7ba7d6d81ab91e","chain-context":"synthetic-unit-chain",guard:"synthetic-unit-guard"}};
 const fault={...copy(healthy),buildId:"synthetic-fault-build"};fault.source.controller="33ccb3d83a52ac6c0d917558e1cd8a935da9e8c85f01183b69263b8524949459";
 const valid=(kind="Q")=>{const name=kind==="Q"?"account-quiet-recover":"account-automatic-cadence",account="synthetic-unit-account",entries={prepare:1,build:1,source:3,walletRead:3,completion:1,group:1};
  return{...copy(healthy),passed:true,cases:[{name,passed:true,calibration:{kind,clock:"host.performance.now",start:100,end:200,durationMs:100,account,snapshot:{view:{phase:kind==="Q"?"review":"ready",account,review:kind==="Q"?{unit:true}:null}},entries,beforeEntries:{completion:0,group:0,source:2},completionEntry:{label:"completion",at:200}}}]};};
 const accept=(label,prior,current,route)=>{const identity=selectCalibrationIdentity(prior.cases[0].calibration.kind,prior,current);assert.equal(identity.route,route,"INSTRUMENT_CALIBRATION_IDENTITY_"+label);responses.push("CALIBRATION_IDENTITY_"+label);};
 const exercise=(label,prior,current,expected=null,alter=()=>{},inputAlter=()=>{})=>{
  const dir=path.join(base,label);fs.mkdirSync(dir);const reportFile=path.join(dir,"report.json"),terminalFile=path.join(dir,"terminal.json"),inputFile=path.join(dir,"input.json");
  const terminal={exit:0,cwd:app,argv:[process.execPath,__filename,"--evidence-dir",dir,"--case",prior.cases[0].name]};alter(prior,current,terminal);
  fs.writeFileSync(reportFile,JSON.stringify(prior));fs.writeFileSync(terminalFile,JSON.stringify(terminal));
  const input={schema:1,records:[{report:reportFile,reportSha256:sha(fs.readFileSync(reportFile)),terminal:terminalFile,terminalSha256:sha(fs.readFileSync(terminalFile))}]};inputAlter(input);fs.writeFileSync(inputFile,JSON.stringify(input));
  const loaded={};let red=null;try{loadCalibrations(inputFile,current,loaded);}catch(error){assert.equal(error.code,"ERR_ASSERTION","INSTRUMENT_CALIBRATION_LOADER_ASSERTION_"+label);red=error.message.split("\n")[0];}
  if(expected)assert.equal(red,expected,"INSTRUMENT_CALIBRATION_LOADER_"+label);
  else{assert.equal(red,null,"INSTRUMENT_CALIBRATION_LOADER_"+label);const kind=prior.cases[0].calibration.kind;assert(loaded[kind],"INSTRUMENT_CALIBRATION_LOADER_RECORD_"+label);assert.equal(loaded[kind].identity.route,current.source.controller===healthy.source.controller?"same-artifact":"healthy-artifact operational bound","INSTRUMENT_CALIBRATION_LOADER_ROUTE_"+label);assert.equal(loaded[kind].identity.calibrationBuildId,prior.buildId);assert.equal(loaded[kind].identity.currentBuildId,current.buildId);assert.deepEqual(loaded[kind].identity.calibrationSource,prior.source);assert.deepEqual(loaded[kind].identity.currentSource,current.source);assert.equal(loaded[kind].identity.calibrationControllerSha256,prior.source.controller);assert.equal(loaded[kind].identity.currentControllerSha256,current.source.controller);assert.equal(loaded[kind].identity.sourcePair,loaded[kind].identity.route==="same-artifact"?null:"missing-locked-recheck");}
  responses.push("CALIBRATION_LOADER_"+label);records.push({label,syntheticUnitData:true,expected,red,input:inputFile,inputSha256:sha(fs.readFileSync(inputFile)),reportSha256:input.records[0].reportSha256,terminalSha256:input.records[0].terminalSha256});
 };
 accept("SAME_ARTIFACT",valid(),copy(healthy),"same-artifact");accept("FIXED_Q_PAIR",valid(),copy(fault),"healthy-artifact operational bound");
 exercise("same-Q",valid(),copy(healthy));exercise("same-A",valid("A"),copy(healthy));exercise("fixed-Q-pair",valid(),copy(fault));
 for(const [label,change,expected] of [
  ["unknown-current",(p,c)=>c.source.controller="unknown","source_controller"],
  ["wrong-healthy",p=>p.source.controller="unknown","source_controller"],
  ["second-source",(p,c)=>c.source.guard="changed","source_guard"],
  ["extra-source-key",(p,c)=>c.source.extra="changed","source_keys"],
  ["missing-source-key",(p,c)=>delete c.source.guard,"source_keys"],
  ["same-controller-other-build",(p,c)=>{c.source.controller=p.source.controller;},"buildId"],
  ["missing-build",p=>delete p.buildId,"buildId"],
  ["empty-build",p=>p.buildId="","buildId"],
  ["different-controller-same-build",(p,c)=>c.buildId=p.buildId,"source_controller"]
 ]){
  const prior=valid(),current=copy(fault);change(prior,current);
  assert.throws(()=>selectCalibrationIdentity("Q",prior,current),{code:"ERR_ASSERTION",message:new RegExp("^INSTRUMENT_CALIBRATION_ARTIFACT_"+expected)},"INSTRUMENT_CALIBRATION_IDENTITY_"+label);responses.push("CALIBRATION_IDENTITY_"+label);
  exercise(label,prior,current,"INSTRUMENT_CALIBRATION_ARTIFACT_"+expected);
 }
 assert.throws(()=>selectCalibrationIdentity("A",healthy,fault),{code:"ERR_ASSERTION",message:/^INSTRUMENT_CALIBRATION_ARTIFACT_source_controller/},"INSTRUMENT_CALIBRATION_IDENTITY_A_STRICT");responses.push("CALIBRATION_IDENTITY_A_STRICT");
 exercise("A-cross-artifact",valid("A"),copy(fault),"INSTRUMENT_CALIBRATION_ARTIFACT_source_controller");
 for(const key of ["runnerSha256","fixtureSha256","lock","node","dependencies"]){const current=copy(fault);current[key]=key==="dependencies"?{unit:"changed"}:"changed";assert.throws(()=>selectCalibrationIdentity("Q",healthy,current),{code:"ERR_ASSERTION",message:new RegExp("^INSTRUMENT_CALIBRATION_ARTIFACT_"+key)},"INSTRUMENT_CALIBRATION_IDENTITY_"+key);responses.push("CALIBRATION_IDENTITY_"+key);exercise("common-"+key,valid(),current,"INSTRUMENT_CALIBRATION_ARTIFACT_"+key);}
 for(const [label,expected,alter] of [
  ["failed-report","TERMINAL_SUCCESS",p=>p.passed=false],["failed-terminal","TERMINAL_SUCCESS",(p,c,t)=>t.exit=1],
  ["failed-case","ENDPOINT_CASE",p=>p.cases[0].passed=false],["quiet-count-two","REVIEW_ENTRIES",p=>p.cases[0].calibration.entries.walletRead=2],
  ["wrong-endpoint","PUBLIC_ENDPOINT",p=>p.cases[0].calibration.snapshot.view.phase="ready"],["bad-clock","CLOCK",p=>p.cases[0].calibration.durationMs=101],
  ["all-cases-argv","CASE_ARGV",(p,c,t)=>t.argv.splice(-2,2,"--cases","all")],["wrong-runner-argv","RUNNER_ARGV",(p,c,t)=>t.argv[1]="other.cjs"],
  ["wrong-report-argv","REPORT_ARGV",(p,c,t)=>t.argv[t.argv.indexOf("--evidence-dir")+1]=base]
 ])exercise(label,valid(),copy(fault),"INSTRUMENT_CALIBRATION_"+expected,alter);
 for(const [field,label] of [["reportSha256","REPORT_HASH"],["terminalSha256","TERMINAL_HASH"]])exercise("bad-"+field,valid(),copy(fault),"INSTRUMENT_CALIBRATION_"+label,()=>{},input=>input.records[0][field]="wrong");
 return{syntheticUnitData:true,notRuntimeMeasurement:true,responses,records};
}
async function sourceOracleSelfTest(){
 const kit=sourceOracleKit(),responses=[],expect=(label,fn)=>{assert(fn(),"INSTRUMENT_"+label);responses.push(label);};
 for(const phase of ["ready","building","assessing","reconciling"])expect("PREPARE_PENDING_"+phase,()=>!kit.completed({phase},{prepareCall:1,prepare:1}));
 expect("PREPARE_ENTRY_REQUIRED",()=>!kit.completed({phase:"refused"},{prepareCall:0,prepare:1})&&!kit.completed({phase:"refused"},{prepareCall:1,prepare:0}));
 expect("PREPARE_HEALTHY_AND_WRONG_COMPLETED",()=>kit.completed({phase:"refused"},{prepareCall:1,prepare:1})&&kit.completed({phase:"review"},{prepareCall:1,prepare:1}));
 const full={id:7,status:200,done:true,released:true,task:true,error:null,complete:true};expect("FINAL_READ_COMPLETE",()=>kit.finalRead(full,7));
 for(const [field,value] of [["done",false],["released",false],["task",false],["id",8],["status",500],["error","partial"],["complete",false]])expect("FINAL_READ_"+field,()=>!kit.finalRead({...full,[field]:value},7));
 const bytes=new Uint8Array([1,2,3]),part={done:false,value:bytes},done={done:true},reader={n:0,read(){assert.equal(this,reader);return Promise.resolve(this.n++?done:part);},releaseLock(){assert.equal(this,reader);return 19;}},r={error:null};let released=0;
 const observed=kit.readerObserver(reader,r,()=>released++);assert.equal(await observed.read(),part,"INSTRUMENT_READER_RESULT_IDENTITY");assert.equal(part.value,bytes,"INSTRUMENT_READER_BYTES_IDENTITY");assert.equal(await observed.read(),done,"INSTRUMENT_READER_DONE_IDENTITY");assert.equal(observed.releaseLock(),19,"INSTRUMENT_READER_RELEASE_RESULT");expect("READER_PASSTHROUGH",()=>r.done&&r.released&&released===1);
 const readError=Error("reader sentinel"),releaseError=Error("release sentinel"),failed={read(){assert.equal(this,failed);return Promise.reject(readError);},releaseLock(){assert.equal(this,failed);throw releaseError;}},failedRecord={error:null},failedObserver=kit.readerObserver(failed,failedRecord,()=>{throw Error("INSTRUMENT_FAILED_RELEASE_CALLBACK");});
 await assert.rejects(failedObserver.read(),error=>error===readError,"INSTRUMENT_READER_ORIGINAL_REJECTION");assert.throws(()=>failedObserver.releaseLock(),error=>error===releaseError,"INSTRUMENT_READER_ORIGINAL_RELEASE_ERROR");expect("READER_FAILURE_PASSTHROUGH",()=>failedRecord.released!==true);
 const task={};kit.taskSnapshot(task,()=>({phase:"reconciling"}));await new Promise(resolve=>setImmediate(resolve));for(let i=0;i<20&&!task.task;i++)await new Promise(resolve=>setTimeout(resolve,1));expect("TASK_CALLBACK_SNAPSHOT",()=>task.task&&task.view.phase==="reconciling");
 const listeners=new Set(),controller={getView:()=>({phase:"ready"}),subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);}},queued=[];let actions=0;
 const once=kit.readyOnce(controller,v=>v.phase==="ready",()=>actions++,()=>({phase:"refused"}),fn=>queued.push(fn));for(const fn of [...listeners]){fn();fn();}expect("READY_BEFORE_CONTINUATION",()=>once.record.fired===1&&actions===1&&once.record.continuation===null&&listeners.size===0);queued.shift()();expect("READY_ONE_SHOT_CONTINUATION",()=>once.record.continuation.phase==="refused"&&queued.length===0);once.stop();
 const cancel={id:7,document:"doc",sameDocument:true,released:false,task:true,view:{phase:"refused"},requestAt:100,sourceAt:90,actionAt:200,abortAt:300,asynchronous:false},host={id:7,document:"doc",age:100};expect("CANCEL_VALID",()=>kit.cancellation(cancel,host));
 for(const [field,value] of [["id",8],["document","other"],["sameDocument",false],["released",true],["task",false],["requestAt",-1],["sourceAt",-1],["abortAt",1300],["actionAt",400]])expect("CANCEL_"+field,()=>!kit.cancellation({...cancel,[field]:value},host));
 expect("CANCEL_STAGE_DEADLINE",()=>!kit.cancellation(cancel,{...host,age:30000}));expect("CANCEL_REQUEST_DEADLINE",()=>!kit.cancellation({...cancel,requestAt:0,sourceAt:0,actionAt:7900,abortAt:8000},host));expect("CANCEL_SOURCE_DEADLINE",()=>!kit.cancellation({...cancel,requestAt:7990,sourceAt:0,actionAt:7990,abortAt:8000},host));expect("CANCEL_DISPOSE_DETACH",()=>!kit.cancellation({...cancel,dispose:true},host));
 expect("MISS_READ_LIFETIME",()=>kit.missWindow(8999,true)===1&&kit.missWindow(9000,true)<=0&&kit.missWindow(100,false)===1000);expect("FIXED_CALIBRATION_FORMULA",()=>kit.bound(100)===15000&&kit.bound(10000)===35000);
 // Mutate the actual function source used by the page, then require its witness to fail
 // at the named instrument assertion. Definitions and executed bytes are retained as data.
 const mutants=[],source=sourceOracleKit.toString();
 const mutant=async(name,old,replacement,witness)=>{
  const scope=name.startsWith("PREPARE_PENDING_GATE_")?kit.completed.toString():source;assert.equal(scope.split(old).length,2,"INSTRUMENT_MUTANT_UNIQUE_"+name);const changed=scope===source?source.replace(old,replacement):source.replace(scope,scope.replace(old,replacement)),candidate=Function("return ("+changed+")")()();let red=null;
  try{assert(await witness(candidate),"INSTRUMENT_"+name);}catch(error){assert.equal(error.code,"ERR_ASSERTION","INSTRUMENT_MUTANT_ASSERTION_"+name);assert.equal(error.message,"INSTRUMENT_"+name,"INSTRUMENT_MUTANT_PRIMARY_"+name);red=error.message;}
  assert(red,"INSTRUMENT_MUTANT_SURVIVED_"+name);mutants.push({name,old,replacement,source:changed,sha256:sha(changed),redAt:red});responses.push("MUTANT_"+name);
 };
 await mutant("PREPARE_TRUE_ENTRY","entries.prepareCall>=1&&","true&&",k=>!k.completed({phase:"refused"},{prepareCall:0,prepare:1}));
 await mutant("PREPARE_LEASE_ENTRY","entries.prepare>=1&&","true&&",k=>!k.completed({phase:"review"},{prepareCall:1,prepare:0}));
 for(const phase of ["ready","connecting","assessing","reconciling","building","signing","checking","submitting"])await mutant("PREPARE_PENDING_GATE_"+phase,JSON.stringify(phase),JSON.stringify("removed-"+phase),k=>!k.completed({phase},{prepareCall:1,prepare:1}));
 for(const [name,old,replacement,bad] of [
  ["REQUEST","r.id===id&&","true&&",{id:8}],["STATUS","r.status===200&&","true&&",{status:500}],
  ["DONE","r.done===true&&","true&&",{done:false}],["RELEASE","r.released===true&&","true&&",{released:false}],
  ["TASK","r.task===true&&","true&&",{task:false}],["ERROR","r.error===null&&","true&&",{error:"partial"}],
  ["COMPLETE","r.complete===true","true",{complete:false}]
 ])await mutant("FINAL_READ_GATE_"+name,old,replacement,k=>!k.finalRead({...full,...bad},7));
 for(const [name,old,replacement,bad,badHost] of [
  ["REQUEST","r.id!==host.id||","",{id:8}], ["DOCUMENT","r.document!==host.document||","",{document:"other"}],
  ["DOCUMENT_LOSS","!r.sameDocument||","",{sameDocument:false}], ["POST_RELEASE","r.released||","",{released:true}],
  ["TASK","!r.task||","",{task:false}], ["SNAPSHOT","!r.view||","",{view:null}],
  ["PAGE_CLOCK","![r.requestAt,r.sourceAt,r.actionAt,r.abortAt].every(finite)||","",{requestAt:-1}],
  ["STAGE_AGE","host.age>=30000","false",{}, {age:30000}],
  ["SYNC_LATENCY","latency<=limit","true",{abortAt:1300}], ["ASYNC_LATENCY","latency<limit","true",{asynchronous:true,requestAt:4000,sourceAt:4000,actionAt:0,abortAt:8000}],
  ["ACTION_ORDER","latency>=0&&","true&&",{actionAt:400}],
  ["REQUEST_DEADLINE","r.abortAt-r.requestAt<8000&&","true&&",{requestAt:0,sourceAt:7900,actionAt:7900,abortAt:8000}],
  ["SOURCE_DEADLINE","r.abortAt-r.sourceAt<8000&&","true&&",{requestAt:7900,sourceAt:0,actionAt:7900,abortAt:8000}],
  ["DISPOSE_DETACH","(!r.dispose||finite(r.detachAt))","true",{dispose:true}]
 ])await mutant("CANCEL_GATE_"+name,old,replacement,k=>!k.cancellation({...cancel,...bad},{...host,...badHost}));
 const armWitness=k=>{const o={document:"doc",finalReads:[]};k.armFinal(o,{sourceAt:100,id:5});assert.equal(k.finalEvent(o,{path:"/other",sourceAt:100,id:6}),null,"INSTRUMENT_ARM_IGNORES_OTHER");const r=k.finalEvent(o,{path:"/api/v0/blocks/latest",sourceAt:100,id:7});return r?.armed&&r.id===7&&o.finalReads[0]===r&&o.finalArm===null;};
 expect("FINAL_READ_RUNTIME_ARM_RECORD",()=>armWitness(kit));
 await mutant("FINAL_READ_RUNTIME_ARM_MISSING","oracle.finalArm={sourceAt:binding.sourceAt,metadataId:binding.id};","oracle.finalArm=null;",armWitness);
 await mutant("FINAL_READ_RUNTIME_RECORD_MISSING","oracle.finalReads.push(r);","",armWitness);
 const oneShotWitness=k=>{const listeners=new Set(),queue=[],c={getView:()=>({phase:"ready"}),subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);}};let actions=0;const o=k.readyOnce(c,()=>true,()=>actions++,()=>({phase:"refused"}),fn=>queue.push(fn));for(const fn of [...listeners]){fn();fn();}const before=o.record.continuation===null&&o.record.fired===1&&actions===1;queue.forEach(fn=>fn());o.stop();return before&&o.record.continuation?.phase==="refused"&&listeners.size===0;};
 await mutant("READY_ONE_SHOT_GATE","if(closed||!qualify(view))return;","if(!qualify(view))return;",oneShotWitness);
 await mutant("READY_QUEUE_LANDMARK","enqueue(()=>{record.continuation=snapshot();});","record.continuation=snapshot();",oneShotWitness);
 const readerWitness=async k=>{const part={done:false,value:new Uint8Array([9,8])},done={done:true},record={error:null};let callbacks=0;const original={n:0,read(){if(this!==original)return Promise.resolve({done:false});return Promise.resolve(this.n++?done:part);},releaseLock(){return this===original?11:0;}};const r=k.readerObserver(original,record,()=>callbacks++);return await r.read()===part&&await r.read()===done&&r.releaseLock()===11&&record.done&&record.released&&callbacks===1;};
 await mutant("READER_RECEIVER","const promise=Reflect.apply(value,target,args);","const promise=Reflect.apply(value,{},args);",readerWitness);
 await mutant("READER_DONE_WIRING","record.done=true","record.done=false",readerWitness);
 await mutant("READER_RELEASE_WIRING","record.released=true","record.released=false",readerWitness);
 await mutant("READER_CALLBACK_WIRING","onReleased();","",readerWitness);
 const taskWitness=async k=>{const r={};k.taskSnapshot(r,()=>({phase:"reconciling"}));for(let i=0;i<50&&!r.task;i++)await new Promise(resolve=>setTimeout(resolve,1));return r.task&&r.view?.phase==="reconciling";};
 await mutant("TASK_OWNED_SNAPSHOT","record.view=snapshot();","",taskWitness);
 const stages=stageOracleSelfTest(kit);responses.push(...stages.responses);
 const stageMutants=[];
 for(const [name,scope,edits,expected] of [
  ["relative-entries",kit.relative,[['entries[key]-(before[key]??0)','entries[key]']],"STAGE_ONLY_PRIOR_ENTRIES_PENDING"],
  ["assessment-call-selection",kit.needsPreparation,[["relative(entries,before).prepareCall>=1","false"]],"STAGE_CALLED_ASSESSMENT_REQUIRES_PREPARATION"],
  ["prepare-uses-absolute",kit.preparation,[["completed(view,delta)","completed(view,entries)"]],"STAGE_ONLY_PRIOR_ENTRIES_PENDING"],
  ["clean-prior-call-baseline",kit.preparation,[["if(!proof.clean)","if(false)"]],"STAGE_UNCLEAN_PRIOR_PREPARE_REJECTED"],
  ["ready-call-false-decline",kit.preparation,[["&&view.phase!==\"ready\"",""],["proof.before?.phase!==\"ready\"&&","true&&"]],"STAGE_READY_CALL_AWAITS_LEASE"],
  ["assessment-owned-progress",kit.watchStage,[["record.progress&&!busy(view)","!busy(view)"]],"STAGE_UNOWNED_READY_NOT_PUBLICATION"],
  ["assessment-queued-callback",kit.watchStage,[["enqueue(()=>{if(closed)return;try{record[field]=snapshot();}catch(error){record.errors.push(String(error));}});","record[field]=snapshot();"]],"STAGE_ASSESSMENT_MARKER_QUEUED"],
  ["input-null-progression",kit.inputOnce,[["if(!record.sawNull)return;","if(false)return;"]],"INPUT_ENABLE_ENTRY_NOT_COMPLETION_false"],
  ["review-account-carrier",kit.carrier,[["&&dom.codes.includes(view.review.account)",""]],"DOM_REVIEW_WRONG_IDENTITY_REJECTED"],
  ["restore-unowned-terminal",kit.watchStage,[["queue(\"preLease\")","queue(\"terminal\")"]],"STAGE_SETUP_TERMINAL_NOT_OWNED"],
  ["owned-publication-progress",kit.ownedPublication,[["record.progress&&","true&&"]],"STAGE_OWNED_PUBLICATION_PROGRESS_GATE"],
  ["negative-unchanged-deciding",kit.negativeEvidence,[["projection.carrierChanged===true","true"]],"DOM_NEGATIVE_UNCHANGED_NONDECIDING"]
 ]){
  const original=scope.toString();let changedScope=original;for(const [old,replacement] of edits){assert.equal(changedScope.split(old).length,2,"INSTRUMENT_STAGE_MUTANT_UNIQUE_"+name);changedScope=changedScope.replace(old,replacement);}
  const changed=source.replace(original,changedScope);assert.notEqual(changed,source,"INSTRUMENT_STAGE_MUTANT_APPLIED_"+name);const candidate=Function("return ("+changed+")")()();let red=null;
  try{stageOracleSelfTest(candidate);}catch(error){assert.equal(error.code,"ERR_ASSERTION","INSTRUMENT_STAGE_MUTANT_ASSERTION_"+name);red=error.message.split("\n")[0];}
  assert.equal(red,"INSTRUMENT_"+expected,"INSTRUMENT_STAGE_MUTANT_PRIMARY_"+name);stageMutants.push({name,edits,source:changed,sha256:sha(changed),redAt:red});responses.push("STAGE_MUTANT_"+name);
 }
 const representation=await representationOracleSelfTest(kit);responses.push(...representation.responses);
 for(const [name,old,replacement,expected] of [
  ["FINAL_IDENTITY_CAPTURE_OMISSION","state.finalReadDiagnostic=diagnostic;state.finalReadError=error;","", "INSTRUMENT_FINAL_IDENTITY_DIAGNOSTIC_CAPTURE"],
  ["FINAL_IDENTITY_POLL_OMISSION","throw state.finalReadError;","return;", "INSTRUMENT_FINAL_IDENTITY_DIAGNOSTIC_POLL"]
 ]){
  assert.equal(source.split(old).length,2,"INSTRUMENT_FINAL_IDENTITY_MUTANT_UNIQUE");const changed=source.replace(old,replacement),candidate=Function("return ("+changed+")")()();let red=null;
  try{await representationOracleSelfTest(candidate);}catch(error){assert.equal(error.code,"ERR_ASSERTION","INSTRUMENT_FINAL_IDENTITY_MUTANT_ASSERTION");red=error.message.split("\n")[0];}
  assert.equal(red,expected,"INSTRUMENT_FINAL_IDENTITY_MUTANT_PRIMARY");representation.controls.push({name,old,replacement,source:changed,sha256:sha(changed),redAt:red});responses.push("MUTANT_"+name);
 }
 const calibration=calibrationSelfTest();responses.push(...calibration.responses);
 return{responses,mutants,stageMutants,stages,representation,calibration,reader:{receiver:true,resultObject:true,bytes:true,release:true},pendingRejected:true};
}
async function representationOracleSelfTest(kit){
 const responses=[],controls=[],expect=(label,value)=>{assert(value,"INSTRUMENT_"+label);responses.push(label);};
 const listeners=new Set(),queue=[];let view={phase:"confirmed",account:"A",stakeAddress:"stakeA"};const controller={getView:()=>view,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);}},snapshot=()=>({view:structuredClone(view)}),emit=next=>{view=next;for(const fn of [...listeners])fn();};
 assert.throws(()=>kit.inputOnce(null,snapshot),/INSTRUMENT_PUBLIC_INPUT_CONTROLLER_MISSING/);responses.push("CONNECTED_MISSING_CONTROLLER_REFUSED");
 const observed=kit.inputOnce(controller,snapshot,fn=>queue.push(fn));emit(view);expect("CONNECTED_STALE_RAW_DOM_NOT_ACQUISITION",!observed.record.observed&&!observed.record.sawNull&&queue.length===0);
 emit({...view,account:null,stakeAddress:null});emit({phase:"confirmed",account:"C",stakeAddress:"stakeC"});emit(view);
 expect("CONNECTED_CALLBACK_RESERVED_ONCE",queue.length===1&&observed.record.observed===null&&listeners.size===0);queue.shift()();
 const input={...observed.record,key:"synthetic-wrong-C",expected:"B",beforeRewards:[],expectedRewards:[],rewardReplies:[{value:[]}]},record={};
 assert.throws(()=>assertPublicInput(input,record),{code:"ERR_ASSERTION",message:"PUBLIC_INPUT_CURRENT_ACCOUNT"});
 expect("CONNECTED_WRONG_C_EVIDENCE_BEFORE_ASSERT",record.inputProgress[input.key].observed.view.account==="C"&&record.inputProgress[input.key].rewardReplies.length===1);
 input.observed.view.account="mutated-after-capture";expect("CONNECTED_EVIDENCE_IMMUTABLE_COPY",record.inputProgress[input.key].observed.view.account==="C");observed.stop();expect("CONNECTED_INPUT_CLEANUP",listeners.size===0&&queue.length===0);
 const valid={...structuredClone(record.inputProgress[input.key]),expected:"C"};expect("CONNECTED_STRICT_IDENTITY_SUCCESS",assertPublicInput(valid).observed.view.account==="C");
 assert.throws(()=>assertPublicInput({...valid,expectedRewards:["wrong"]}),{code:"ERR_ASSERTION",message:"INSTRUMENT_PUBLIC_INPUT_EXACT_REWARD_REPLY"});responses.push("CONNECTED_STRICT_REWARDS_UNCHANGED");
 const callback=kit.inputOnce(controller,()=>{throw Error("callback sentinel");},fn=>queue.push(fn));emit({...view,account:null});emit({...view,account:"B"});queue.shift()();expect("CONNECTED_CALLBACK_ERROR_RETAINED",callback.record.errors[0]==="Error: callback sentinel");callback.stop();
 const cancelled=kit.inputOnce(controller,snapshot,fn=>queue.push(fn));emit({...view,account:null});emit({...view,account:"B"});cancelled.stop();queue.shift()();expect("CONNECTED_CLOSED_QUEUE_CANNOT_CAPTURE",cancelled.record.observed===null&&listeners.size===0);
 const current={phase:"confirmed",message:"confirmed",stakeAddress:"stakeB",review:null,recovery:{status:"absent"}},dom={status:"confirmed",address:"stakeB",codes:["A","B"],text:"A B",review:false};
 expect("CONNECTED_SELECTED_ADDRESS_CARRIER",kit.carrier(current,dom));expect("CONNECTED_WRONG_ADDRESS_REJECTED",!kit.carrier(current,{...dom,address:"stakeC"}));expect("CONNECTED_UNRELATED_RAW_B_REJECTED",!kit.carrier(current,{...dom,address:"stakeA",text:"B",codes:["B"]}));
 expect("CONNECTED_TRANSACTION_A_INDEPENDENT",dom.codes.includes("A")&&current.stakeAddress==="stakeB"&&dom.address!=="A");
 const binding={sourceAt:100,metadataId:5,document:"synthetic-document"},original=Error("INSTRUMENT_FINAL_READ_RUNTIME_ARM_MISSING"),state={finalReadDiagnostic:null,finalReadError:null};let aborts=0;
 const result=await kit.captureFinalIdentity(state,binding,async()=>{throw original;},async()=>{aborts++;});
 expect("FINAL_IDENTITY_DIAGNOSTIC_CAPTURE",result===null&&state.finalReadDiagnostic?.error===original.message&&aborts===1&&state.finalReadError===original);
 let caught=null;try{kit.checkFinalDiagnostic(state,binding);}catch(error){caught=error;}expect("FINAL_IDENTITY_DIAGNOSTIC_POLL",caught===original);
 assert.throws(()=>kit.checkFinalDiagnostic(state,{...binding,metadataId:6}),/INSTRUMENT_FINAL_READ_DIAGNOSTIC_BINDING/);responses.push("FINAL_IDENTITY_DIAGNOSTIC_BOUND");
 const next={finalReadDiagnostic:null,finalReadError:null};expect("FINAL_IDENTITY_CASE_RESET",kit.checkFinalDiagnostic(next,binding)===undefined);const healthy={id:7};expect("FINAL_IDENTITY_HEALTHY_PASSTHROUGH",await kit.captureFinalIdentity(next,binding,async()=>healthy,async()=>{throw Error("unexpected abort");})===healthy&&next.finalReadDiagnostic===null);
 const cleanup={};await kit.captureFinalIdentity(cleanup,binding,async()=>{throw original;},async()=>{throw Error("abort sentinel");});expect("FINAL_IDENTITY_ABORT_CLEANUP_RETAINED",cleanup.finalReadDiagnostic.abortError==="abort sentinel");
 const source=fs.readFileSync(__filename,"utf8"),callers=connectedCallerGate(source);
 const control=(name,span,replacement,label)=>{const changed=source.slice(0,span.start)+replacement+source.slice(span.end);assert.notEqual(changed,source,"INSTRUMENT_CONNECTED_CONTROL_APPLIED_"+name);let red=null;try{connectedCallerGate(changed);}catch(error){assert.equal(error.code,"ERR_ASSERTION","INSTRUMENT_CONNECTED_CONTROL_ASSERTION_"+name);red=error.message.split("\n")[0];}assert.equal(red,label,"INSTRUMENT_CONNECTED_CONTROL_PRIMARY_"+name);controls.push({name,...span,replacement,source:changed,sha256:sha(changed),redAt:red});responses.push("CONNECTED_CALLER_MUTANT_"+name);};
 for(const site of callers.sites){
  control("omit-bind-"+site.key,site.bind,"Promise.resolve()","INSTRUMENT_CONNECTED_BIND_"+site.key);
  control("omit-arm-"+site.key,site.arm,"Promise.resolve()","INSTRUMENT_CONNECTED_CALLER_INVENTORY");
  control("omit-input-"+site.key,site.input,"Promise.resolve()","INSTRUMENT_CONNECTED_INPUT_"+site.key);
  control("raw-dom-"+site.key,site.projection,"page.waitForFunction(b=>document.querySelector('#delegate')?.textContent.includes(b),B)","INSTRUMENT_CONNECTED_RAW_DOM_WAITER_"+site.key);
  const changed=source.slice(0,site.action.start)+site.action.source.replace(/,B\)$/ ,',"cf".repeat(28))')+source.slice(site.action.end);assert.notEqual(changed,source,"INSTRUMENT_CONNECTED_C_SUBSTITUTION_APPLIED");connectedCallerGate(changed);controls.push({name:"wrong-C-data-"+site.key,acceptedWiring:true,source:changed,sha256:sha(changed),expectedRuntimePrimary:"PUBLIC_INPUT_CURRENT_ACCOUNT"});responses.push("CONNECTED_C_DATA_PASSES_WIRING_"+site.key);
 }
 control("transaction-A-replaced-by-B",callers.confirmationA,"region.includes(B)","INSTRUMENT_CONNECTED_CONFIRMATION_A");control("connected-B-allowed-in-confirmation",callers.confirmationB,"true","INSTRUMENT_CONNECTED_CONFIRMATION_NOT_B");
 control("desired-B-completion",callers.inputPredicate,'r=>r?.sawNull&&r.observed?.view.account===r.expected',"INSTRUMENT_CONNECTED_ANY_OBSERVED_INPUT");
 control("omit-preassert-evidence",callers.evidence,"r","INSTRUMENT_CONNECTED_PREASSERT_EVIDENCE");
 control("omit-runtime-evidence",callers.acceptance,"assertPublicInput(r)","INSTRUMENT_CONNECTED_INPUT_RECORD_WIRING");
 control("omit-final-capture",callers.finalCapture,"oracleKit.otherCapture","INSTRUMENT_FINAL_IDENTITY_CAPTURE_WIRING");control("omit-final-poll",callers.finalPoll,"oracleKit.otherPoll","INSTRUMENT_FINAL_IDENTITY_POLL_WIRING");
 const releaseThenSettle={start:callers.release.start,end:callers.settle.end,source:source.slice(callers.release.start,callers.settle.end)};control("retry-settle-before-release",releaseThenSettle,releaseThenSettle.source.replace(callers.release.source,"__RELEASE_SLOT__").replace(callers.settle.source,callers.release.source).replace("__RELEASE_SLOT__",callers.settle.source),"INSTRUMENT_CONNECTED_HELD_PREFIX_ORDER");
 return{responses,controls,callers};
}
function stageOracleSelfTest(kit){
 const responses=[],controls=[],expect=(label,condition)=>{assert(condition,"INSTRUMENT_"+label);responses.push(label);},before={prepareCall:2,prepare:2,build:2},proof={clean:true,direct:true,before:{phase:"ready"},continuation:{public:true}},current={prepareCall:3,prepare:3,build:3};
 const decision=(phase,entries=current,extra={})=>kit.preparation({phase},entries,before,{...proof,...extra}).kind;
 // Explicit synthetic trace of the documented shape; assertion-time counters in
 // the original report are unknown and are not reconstructed here.
 const trace={synthetic:true,notOriginalAssertionCounters:true,domPhase:"ready",publicPrefix:{phase:"building"},newEntries:current,beforeEntries:before,publicEndpoint:{phase:"review"}};
 expect("STAGE_SYNTHETIC_STALE_DOM_BUILDING_PENDING",decision(trace.publicPrefix.phase)==="pending");expect("STAGE_SYNTHETIC_OWNED_REVIEW",decision(trace.publicEndpoint.phase)==="completed");
 expect("STAGE_ONLY_PRIOR_ENTRIES_PENDING",decision("review",before)==="pending");expect("STAGE_NO_CURRENT_CALL_PENDING",decision("review",{...current,prepareCall:2})==="pending");expect("STAGE_NO_CURRENT_LEASE_PENDING",decision("review",{...current,prepare:2})==="pending");
 expect("STAGE_CALLED_ASSESSMENT_REQUIRES_PREPARATION",kit.needsPreparation("assessment",current,before));expect("STAGE_NO_CALL_SUMMARY_READY_IS_ASSESSMENT",!kit.needsPreparation("assessment",before,before));expect("STAGE_ONLY_PRIOR_CALLS_DO_NOT_SELECT_PREPARATION",!kit.needsPreparation("coupled",before,before));
 expect("STAGE_READY_CALL_AWAITS_LEASE",decision("ready",{...current,prepare:2})==="pending");expect("STAGE_READY_CALL_NEVER_SILENT_DECLINE",decision("ready",{...current,prepare:2},{before:{phase:"unavailable"}})==="pending");
 expect("STAGE_WRONG_COMPLETED_REFUSAL_RETURNED",decision("refused")==="completed");expect("STAGE_DUPLICATE_PROGRESS_CAPTURED",decision("review",{prepareCall:4,prepare:4,build:4})==="completed");
 expect("STAGE_PRELEASE_REFUSAL_EMISSION",decision("refused",{...current,prepare:2},{emittedTerminal:true})==="pre-lease-refusal");expect("STAGE_READY_UNEMITTED_REFUSAL_NOT_DECLINE",decision("refused",{...current,prepare:2})==="pending");
 expect("STAGE_NONREADY_DETERMINATE_DECLINE",decision("unavailable",{...current,prepare:2},{before:{phase:"unavailable"}})==="declined-non-ready");expect("STAGE_COUPLED_BASELINE_NOT_CALL_ADMISSION",decision("unavailable",{...current,prepare:2},{direct:false,before:{phase:"unavailable"}})==="pending");expect("STAGE_UNCLEAN_PRIOR_PREPARE_REJECTED",decision("review",current,{clean:false})==="unclean-baseline");
 for(const phase of ["ready","connecting","assessing","reconciling","building","signing","checking","submitting"])expect("STAGE_BUSY_PENDING_"+phase,decision(phase)==="pending");
 const double=(start={phase:"disconnected",account:null,message:"before"})=>{let view=start;const listeners=new Set(),queue=[],controller={getView:()=>view,subscribe(fn){listeners.add(fn);return()=>listeners.delete(fn);}},snapshot=()=>({view:structuredClone(view)});return{controller,listeners,queue,snapshot,emit(next){view=next;for(const fn of [...listeners])fn();},drain(){while(queue.length)queue.shift()();}};};
 const initial=double(),assessment=kit.watchStage(initial.controller,initial.snapshot,fn=>initial.queue.push(fn));initial.emit({phase:"ready",account:"A"});expect("STAGE_UNOWNED_READY_NOT_PUBLICATION",!assessment.record.progress&&assessment.record.publication===null&&initial.queue.length===0);initial.emit({phase:"connecting",account:null});initial.emit({phase:"assessing",account:"A"});initial.emit({phase:"ready",account:"A"});initial.emit({phase:"ready",account:"A"});expect("STAGE_ASSESSMENT_MARKER_QUEUED",assessment.record.progress&&assessment.record.publication===null&&initial.queue.length===2);initial.drain();expect("STAGE_INITIAL_ASSESSMENT_READY_ACCEPTED",assessment.record.publication.view.phase==="ready");assessment.stop();expect("STAGE_PUBLIC_SUBSCRIPTION_CLEANUP",initial.listeners.size===0);
 const setup=double({phase:"ready",account:"A"}),setupWatch=kit.watchStage(setup.controller,setup.snapshot,fn=>setup.queue.push(fn));setup.emit({phase:"disconnected",account:null});setup.drain();expect("STAGE_SETUP_TERMINAL_NOT_OWNED",setupWatch.record.terminal===null&&kit.ownedPublication(setupWatch.record)===null);setup.emit({phase:"connecting",account:null});setup.emit({phase:"assessing",account:"A"});setup.drain();expect("STAGE_SETUP_PREFIX_STILL_PENDING_AFTER_PROGRESS",kit.ownedPublication(setupWatch.record)===null);setup.emit({phase:"ready",account:"A"});setup.drain();expect("STAGE_SETUP_ACTUAL_OWNED_READY",kit.ownedPublication(setupWatch.record)?.view.phase==="ready");setupWatch.stop();
 const acquisition=double({phase:"unavailable",account:"A"}),acquiringWatch=kit.watchStage(acquisition.controller,acquisition.snapshot,fn=>acquisition.queue.push(fn));acquisition.emit({phase:"unavailable",account:null});acquisition.drain();expect("STAGE_ACQUISITION_NULL_NOT_OWNED",acquiringWatch.record.terminal===null&&kit.ownedPublication(acquiringWatch.record)===null);acquisition.emit({phase:"reconciling",account:"B"});acquisition.drain();expect("STAGE_ACQUISITION_PREFIX_STILL_PENDING_AFTER_PROGRESS",kit.ownedPublication(acquiringWatch.record)===null);acquisition.emit({phase:"ready",account:"B"});acquisition.drain();expect("STAGE_ACQUISITION_ACTUAL_OWNED_READY",kit.ownedPublication(acquiringWatch.record)?.view.phase==="ready"&&kit.ownedPublication(acquiringWatch.record).view.account==="B");acquiringWatch.stop();
 expect("STAGE_OWNED_PUBLICATION_PROGRESS_GATE",kit.ownedPublication({progress:false,publication:{view:{phase:"ready"}},terminal:null})===null);
 const preLease=double({phase:"ready",account:"A"}),preLeaseWatch=kit.watchStage(preLease.controller,preLease.snapshot,fn=>preLease.queue.push(fn));preLease.emit({phase:"refused",account:"A"});preLease.drain();expect("STAGE_PRELEASE_REFUSAL_SEPARATE_FROM_ASSESSMENT",preLeaseWatch.record.preLease?.view.phase==="refused"&&kit.ownedPublication(preLeaseWatch.record)===null&&kit.preparation(preLeaseWatch.record.preLease.view,{...current,prepare:2},before,{...proof,emittedTerminal:true}).kind==="pre-lease-refusal");preLeaseWatch.stop();
 const coupled=double(),chain=kit.watchStage(coupled.controller,coupled.snapshot,fn=>coupled.queue.push(fn));coupled.emit({phase:"assessing",account:"A"});coupled.emit({phase:"ready",account:"A"});coupled.emit({phase:"building",account:"A"});coupled.drain();expect("STAGE_CONTINUATION_CAPTURES_ACTUAL_BUILDING",chain.record.publication.view.phase==="building");coupled.emit({phase:"review",account:"A"});expect("STAGE_TERMINAL_MARKER_NOT_PREQUEUED",chain.record.terminal===null);coupled.drain();expect("STAGE_OWNED_TERMINAL_ONE_SHOT",chain.record.terminal.view.phase==="review");chain.stop();
 const failed=double(),failure=kit.watchStage(failed.controller,failed.snapshot,fn=>failed.queue.push(fn));failed.emit({phase:"connecting",account:null});failed.emit({phase:"refused",account:null});failed.drain();expect("STAGE_FAILED_ACQUISITION_PUBLIC_OUTCOME",failure.record.failure.view.phase==="refused");failure.stop();
 for(const changed of [false,true]){const input=double(),observer=kit.inputOnce(input.controller,input.snapshot,fn=>input.queue.push(fn));input.emit({phase:"ready",account:"A"});expect("INPUT_ENABLE_ENTRY_NOT_COMPLETION_"+changed,observer.record.observed===null&&!observer.record.sawNull&&input.queue.length===0);input.emit({phase:"ready",account:null});input.emit({phase:"unavailable",account:"B"});input.emit({phase:"unavailable",account:"B"});expect("INPUT_OBSERVATION_QUEUED_ONCE_"+changed,observer.record.observed===null&&input.queue.length===1);input.drain();const record={...observer.record,expected:"A",beforeRewards:[],expectedRewards:changed?["e1B"]:[],rewardReplies:[{value:changed?["e1B"]:[]}]},evidence=kit.inputEvidence(record);expect("INPUT_WRONG_IDENTITY_CAPTURED_"+changed,evidence.progress&&!evidence.accountMatch&&record.observed.view.account==="B");expect("INPUT_EXACT_REWARD_SEMANTICS_"+changed,evidence.hasRewards&&evidence.rewardsMatch&&evidence.changedRewards===changed);expect("INPUT_WRONG_REWARD_REPLY_REJECTED_"+changed,!kit.inputEvidence({...record,expectedRewards:["wrong"]}).rewardsMatch);observer.stop();expect("INPUT_SUBSCRIPTION_CLEANUP_"+changed,input.listeners.size===0);}
 const review={phase:"review",message:"review",stakeAddress:"stakeA",review:{account:"A",poolId:"pool"}},dom={status:"review",address:"stakeA",review:true,confirm:true,codes:["A","pool"],delegate:false,thanks:false};
 expect("DOM_REVIEW_POSITIVE_CARRIER",kit.carrier(review,dom));expect("DOM_REVIEW_WRONG_IDENTITY_REJECTED",!kit.carrier(review,{...dom,codes:["B","pool"]}));expect("DOM_REVIEW_STALE_STATUS_REJECTED",!kit.carrier(review,{...dom,status:"ready"}));expect("DOM_REVIEW_CHANGED_POSITIVE_WITNESS",kit.carrierChanged(review,{...dom,review:false,confirm:false,codes:[]},dom));expect("DOM_IDENTICAL_ONLY_CONSISTENT_AFTER_OBSERVATION",!kit.carrierChanged(review,dom,dom));
 const unchanged={key:"synthetic-identical",matched:true,carrierChanged:false},changed={key:"synthetic-review",matched:true,carrierChanged:true};expect("DOM_NEGATIVE_UNCHANGED_NONDECIDING",!kit.negativeEvidence(unchanged).deciding&&kit.negativeEvidence(unchanged).designation==="non-deciding consistency observation"&&kit.negativeEvidence(unchanged).projection===unchanged);expect("DOM_NEGATIVE_CHANGED_CARRIER_DECIDING",kit.negativeEvidence(changed).deciding&&kit.negativeEvidence(changed).projection===changed);expect("DOM_NEGATIVE_UNMATCHED_NONDECIDING",!kit.negativeEvidence({...changed,matched:false}).deciding);
 const source=fs.readFileSync(__filename,"utf8"),callers=accountCallerGate(source);responses.push("ACCOUNT_ACTUAL_CALLER_WIRING_GATE");
 const control=(name,start,end,replacement,label)=>{const changed=source.slice(0,start)+replacement+source.slice(end);assert.notEqual(changed,source,"INSTRUMENT_CALLER_CONTROL_APPLIED_"+name);let red=null;try{accountCallerGate(changed);}catch(error){assert.equal(error.code,"ERR_ASSERTION","INSTRUMENT_CALLER_CONTROL_ASSERTION_"+name);red=error.message.split("\n")[0];}assert.equal(red,label,"INSTRUMENT_CALLER_CONTROL_PRIMARY_"+name);controls.push({name,start,end,replacement,source:changed,sha256:sha(changed),redAt:red});responses.push("CALLER_MUTANT_"+name);};
 for(const key of ["eligible-second-click","family-repeat"]){const site=callers.sites.find(site=>site.key===key);control(key,site.start,site.end,"settle()","INSTRUMENT_ACCOUNT_CALLER_LEGACY_SETTLE");}
 control("absolute-prepare-counters",callers.preparation.start,callers.preparation.end,"{}","INSTRUMENT_ACCOUNT_PREPARE_RELATIVE_BASELINE");control("omitted-preaction-subscription",callers.subscription.start,callers.subscription.end,"kit.unwatchedStage","INSTRUMENT_ACCOUNT_STAGE_SUBSCRIPTION");
 control("omitted-current-call-domain-selection",callers.selection.start,callers.selection.end,"false","INSTRUMENT_ACCOUNT_PREPARE_SELECTION_WIRING");
 const grace=callers.inputSites.find(site=>site.key==="grace-cycle");control("omitted-grace-input-subscription",grace.start,grace.end,"Promise.resolve()","INSTRUMENT_ACCOUNT_INPUT_CALLER_INVENTORY");
 control("reconnect-stage-before-setup",callers.reconnectOrder.start,callers.reconnectOrder.end,callers.reconnectOrder.replacement,"INSTRUMENT_RECONNECT_SETUP_ORDER");control("omitted-owned-publication-selection",callers.ownedSelection.start,callers.ownedSelection.end,"null","INSTRUMENT_ACCOUNT_OWNED_PUBLICATION_WIRING");control("post-show-generic-stage-restored",callers.quietGuard.start,callers.quietGuard.end,callers.quietGuard.replacement,"INSTRUMENT_POST_SHOW_NO_GENERIC_STAGE");control("omitted-negative-projection-binding",callers.negativeProjection.start,callers.negativeProjection.end,"{}","INSTRUMENT_DOM_NEGATIVE_PROJECTION_WIRING");
 return{responses,trace,callers,controls};
}
const accountCallerProof=accountCallerGate(fs.readFileSync(__filename,"utf8"));
if(options["prepare-only"]==="yes"){
 sourceOracleSelfTest().then(result=>{assert(result.responses.length>0,"INSTRUMENT_SOURCE_ORACLE_RESPONDS_MISSING");fs.writeFileSync(path.join(output,"source-oracle-selftest.json"),JSON.stringify(result,null,2));console.log("SOURCE_ORACLE_RESPONDS "+JSON.stringify({responses:result.responses,mutants:result.mutants.map(x=>({name:x.name,redAt:x.redAt,sha256:x.sha256}))}));console.log("PREPARED_SSR_TRIPWIRE "+options.preload);},error=>{console.error(error);process.exitCode=1;});
}else{
for(const name of ["playwright","chromium"])assert(typeof options[name]==="string"&&path.isAbsolute(options[name]),"Expected absolute --"+name);
assert(fs.statSync(options.playwright).isDirectory(),"Playwright must be an existing package directory");
const playwrightMetadata=path.join(options.playwright,"package.json");
assert.equal(JSON.parse(fs.readFileSync(playwrightMetadata,"utf8")).name,"playwright","Expected the Playwright package");
assert(fs.statSync(options.chromium).isFile(),"Chromium must be an existing executable file");fs.accessSync(options.chromium,fs.constants.X_OK);
const sdk=loadDelegationSource(),raw=sdk.load("source-cbor"),address=raw.addressBech32(chain.addressHex),account=chain.accountBech32;
const baseSlot=BigInt(chain.slot),baseTime=1596059091000+Number(baseSlot-4492800n)*1000;
const id=n=>n.toString(16).padStart(64,"0"),clone=structuredClone;
function point(slot){return{slot:Number(slot),block_height:Number(slot-100000000n),block_time:(1596059091000+Number(slot-4492800n)*1000)/1000,block:id(Number(slot)),index:0};}
function scenario(registered){
 const txs={},routes=new Map(),tx=(hash,at,extra={})=>txs[hash]={hash,valid_contract:true,...point(at),stake_cert_count:0,delegation_count:0,pool_update_count:0,pool_retire_count:0,...extra};
 tx(chain.fundingId,baseSlot-1000n);tx(chain.poolRegistrationId,baseSlot-4000n,{pool_update_count:1});if(registered)tx(chain.registrationId,baseSlot-3000n,{stake_cert_count:1});
 const history=hash=>({tx_hash:hash,tx_slot:txs[hash].slot,block_height:txs[hash].block_height,block_time:txs[hash].block_time});
 routes.set("/epochs/latest",{epoch:664});routes.set("/epochs/664/parameters",{epoch:664,protocol_major_ver:11,protocol_minor_ver:0,min_fee_a:44,min_fee_b:155381,key_deposit:"2000000",coins_per_utxo_size:"4310",max_tx_size:16384,max_val_size:"5000",a0:0.3});
 routes.set("/accounts/"+account,{stake_address:account,registered,active:false,active_epoch:registered?664:null,pool_id:null,controlled_amount:"100000000",withdrawable_amount:"7000000"});
 routes.set("/accounts/"+account+"/registrations",registered?[{...history(chain.registrationId),action:"registered",deposit:"1000000"}]:[]);routes.set("/accounts/"+account+"/delegations",[]);
 routes.set("/pools/"+chain.poolHash,{pool_id:chain.poolId,hex:chain.poolHash,registration:[chain.poolRegistrationId],retirement:[],margin_cost:0.05});
 routes.set("/pools/"+chain.poolHash+"/metadata",{pool_id:chain.poolId,hex:chain.poolHash,ticker:"EASY1"});routes.set("/pools/"+chain.poolHash+"/updates",[{tx_hash:chain.poolRegistrationId,cert_index:0,action:"registered"}]);
 routes.set("/pools/retired",[]);routes.set("/pools/retiring",[]);routes.set(`/txs/${chain.poolRegistrationId}/pool_updates`,[{cert_index:0,pool_id:chain.poolId,active_epoch:664}]);routes.set(`/txs/${chain.registrationId}/stakes`,[{cert_index:0,address:account,registration:true}]);
 const row={address,tx_hash:chain.fundingId,output_index:0,tx_index:999,amount:[{unit:"lovelace",quantity:"100000000"}],block:txs[chain.fundingId].block,data_hash:null,inline_datum:null,reference_script_hash:null};
 routes.set("/addresses/"+address+"/utxos",[row]);routes.set(`/txs/${chain.fundingId}/utxos`,{hash:chain.fundingId,inputs:[],outputs:[{...clone(row),collateral:false}]});
 return{txs,routes,history};
}
function pythonHash(hex,size=32){const r=spawnSync("python3",["-c",`import sys,hashlib;print(hashlib.blake2b(bytes.fromhex(sys.stdin.read()),digest_size=${size}).hexdigest())`],{input:hex,encoding:"utf8"});assert.equal(r.status,0);return r.stdout.trim();}
// The second operation's reviewed body is a literal; it must equal the accepted registered vector with only its TTL bytes substituted.
{const v=vectors.find(x=>x.registered),b=fixture.secondOperation,hex=n=>BigInt(n).toString(16).padStart(8,"0");assert.equal(BigInt(b.ttl),BigInt(b.constructionSlot)+600n,"SECOND_TTL_RULE");assert.equal(v.bodyHex.split("031a"+hex(v.ttl)).length,2,"UNIQUE_TTL_SEGMENT");assert.equal(b.bodyHex,v.bodyHex.replace("031a"+hex(v.ttl),"031a"+hex(b.ttl)),"SECOND_BODY_IS_TTL_SUBSTITUTION");assert.equal(pythonHash(b.bodyHex),b.txId,"SECOND_LITERAL_ID");assert.notEqual(b.txId,v.txId);}
assert.equal(parseInt("0007a120",16),Number(fixture.insufficientFundsLovelace),"INSUFFICIENT_FUNDS_FIXTURE");
const signers=[keys.paymentSeed,keys.stakeSeed].map(seed=>{const privateKey=crypto.createPrivateKey({key:Buffer.from("302e020100300506032b657004220420"+seed,"hex"),format:"der",type:"pkcs8"});const publicHex=crypto.createPublicKey(privateKey).export({format:"der",type:"spki"}).subarray(-32).toString("hex");return{privateKey,publicHex,hash:pythonHash(publicHex,28)};}).sort((a,b)=>a.hash.localeCompare(b.hash));

// Breakpoints observe entry to the served functions without replacing the controller or adding production hooks.
async function observeAccountEntries(page,record){
 const ts=require("typescript"),definitions=[],files=fs.readdirSync(path.join(app,".next/static/chunks")).filter(x=>x.endsWith(".js"));
 const predicates={prepare:x=>x.includes(".buildStakeTransaction"),source:x=>x.includes("sourceAbort")&&x.includes("constructionTip:")&&x.includes(".provenance.identity")&&x.includes(".observation!=="),group:x=>x.includes('"reconciling"'),stage:x=>x.includes('.stage="source"')&&x.includes(".deadline="),completion:x=>x.includes("stakingStatus:null")&&x.includes(".code")&&x.includes('"passive"')&&x.includes('"summary"')};
 for(const file of files){const code=fs.readFileSync(path.join(app,".next/static/chunks",file),"utf8"),builder=code.match(/buildStakeTransaction:\(\)=>[$\w]+/),needs=Object.values(predicates).some(p=>p(code));if(!builder&&!needs&&!/\brecheck:/.test(code))continue;
  const tree=ts.createSourceFile(file,code,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS),nodes=[],walletReads=[];const walk=n=>{if((ts.isFunctionDeclaration(n)||ts.isFunctionExpression(n)||ts.isArrowFunction(n))&&n.body&&ts.isBlock(n.body))nodes.push(n);if(ts.isPropertyAssignment(n)&&n.name.getText(tree)==="recheck"&&ts.isIdentifier(n.initializer)){let owner=n.parent;while(owner&&!ts.isFunctionLike(owner))owner=owner.parent;if(owner?.body)walletReads.push({name:n.initializer.text,owner});}ts.forEachChild(n,walk);};walk(tree);
  for(const value of walletReads){const hits=nodes.filter(n=>n.name?.text===value.name&&n.parent===value.owner.body);assert.equal(hits.length,1,"WALLET_RECHECK_FUNCTION_ANCHOR_UNIQUE");const n=hits[0];definitions.push({label:"walletRead",file,start:n.body.statements[0].getStart(tree),bytes:n.end-n.pos,sha256:sha(n.getText(tree))});}
  for(const [label,predicate] of Object.entries(predicates)){const hits=nodes.filter(n=>predicate(n.getText(tree))).sort((a,b)=>a.end-a.pos-(b.end-b.pos));if(hits.length){const n=hits[0];definitions.push({label,file,start:n.body.statements[label==="stage"?1:label==="group"?2:0]?.getStart(tree)??n.body.getStart(tree)+1,parameter:n.parameters[0]?.name.getText(tree),sourceParameter:n.parameters[2]?.name.getText(tree),bytes:n.end-n.pos,sha256:sha(n.getText(tree))});
   if(label==="prepare"){
    let enclosing=n.parent;while(enclosing&&!ts.isFunctionLike(enclosing))enclosing=enclosing.parent;
    assert(enclosing?.body&&ts.isBlock(enclosing.body),"INSTRUMENT_PREPARE_CALL_ENCLOSING_FUNCTION");
    let lease=0,readyAdmission=0;const scan=node=>{if(node!==enclosing&&ts.isFunctionLike(node))return;
     if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&node.expression.name.text==="withNewOperation")lease++;
     if(ts.isBinaryExpression(node)&&[ts.SyntaxKind.ExclamationEqualsEqualsToken,ts.SyntaxKind.ExclamationEqualsToken].includes(node.operatorToken.kind)&&
      [node.left,node.right].some(x=>ts.isStringLiteral(x)&&x.text==="ready"))readyAdmission++;
     ts.forEachChild(node,scan);};scan(enclosing);
    assert.equal(lease,1,"INSTRUMENT_PREPARE_CALL_LEASE_ANCHOR_UNIQUE");assert.equal(readyAdmission,1,"INSTRUMENT_PREPARE_CALL_READY_ADMISSION_UNIQUE");
    const first=enclosing.body.statements.find(statement=>!ts.isEmptyStatement(statement));assert(first,"INSTRUMENT_PREPARE_CALL_STATEMENT_ZERO");
    definitions.push({label:"prepareCall",file,start:first.getStart(tree),functionStart:enclosing.getStart(tree),functionEnd:enclosing.end,leaseCallbackStart:n.getStart(tree),anchors:{withNewOperation:lease,readyInequality:readyAdmission},bytes:enclosing.end-enclosing.pos,sha256:sha(enclosing.getText(tree))});
   }
  }}
  if(builder){const name=builder[0].split("=>")[1],hits=nodes.filter(n=>n.name?.text===name);assert.equal(hits.length,1,"BUILD_ENTRY_ANCHOR_UNIQUE");const n=hits[0];definitions.push({label:"build",file,start:n.body.statements[0].getStart(tree),bytes:n.end-n.pos,sha256:sha(n.getText(tree))});}
 }
 for(const label of [...Object.keys(predicates),"prepareCall","build","walletRead"])assert.equal(definitions.filter(x=>x.label===label).length,1,"ACCOUNT_ENTRY_ANCHOR_UNIQUE "+label);
 const cdp=await page.context().newCDPSession(page),counts=Object.fromEntries(definitions.map(x=>[x.label,0])),events=[],faults=[],pending=new Set(),ids=new Map();let active=true;
 await cdp.send("Debugger.enable");for(const d of definitions){const result=await cdp.send("Debugger.setBreakpointByUrl",{urlRegex:"/_next/static/chunks/"+d.file.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")+"$",lineNumber:0,columnNumber:d.start});ids.set(result.breakpointId,d);}
 cdp.on("Debugger.paused",event=>{const task=(async()=>{try{for(const id of event.hitBreakpoints||[]){const definition=ids.get(id),label=definition?.label;if(label&&active){counts[label]++;const expression=label==="stage"?"JSON.stringify({clock:Date.now(),deadline:"+definition.parameter+".deadline,kind:"+definition.parameter+".kind,revision:"+definition.parameter+".revision,credential:"+definition.parameter+".credential,token:"+definition.parameter+".token})":label==="source"?"JSON.stringify({clock:Date.now(),token:"+definition.sourceParameter+"?.token??null,kind:"+definition.sourceParameter+"?.kind??null,aborted:"+definition.sourceParameter+"?.abort.signal.aborted??false})":"Date.now()";const value=await cdp.send("Debugger.evaluateOnCallFrame",{callFrameId:event.callFrames[0].callFrameId,expression,returnByValue:true});const measured=label==="stage"||label==="source"?JSON.parse(value.result.value):{clock:value.result.value};events.push({label,at:Date.now(),...measured});if(label==="stage")assert(measured.deadline-measured.clock>34900&&measured.deadline-measured.clock<=35000,"ACTUAL_SOURCE_GROUP_DEADLINE_35000");}}}catch(error){faults.push(failureText(error));}finally{await cdp.send("Debugger.resume").catch(()=>{});}})();pending.add(task);task.finally(()=>pending.delete(task));});
 record.accountEntries={definitions,counts,events,faults};return{counts,async stop(){if(!active)return;active=false;try{for(const id of ids.keys())await cdp.send("Debugger.removeBreakpoint",{breakpointId:id});await Promise.all([...pending]);}catch(error){faults.push(failureText(error));}finally{try{await cdp.detach();}catch(error){faults.push(failureText(error));}}}};
}

async function freePort(port=0){const s=net.createServer();s.listen(port,"127.0.0.1");await once(s,"listening");const p=s.address().port;await new Promise(r=>s.close(r));return p;}
function failureText(error){return(error instanceof assert.AssertionError&&!error.generatedMessage?String(error.message):String(error?.name||"Error")+": "+String(error?.message??error)).split("\n")[0];}
function descendants(pid){try{return fs.readFileSync(`/proc/${pid}/task/${pid}/children`,"utf8").trim().split(/\s+/).filter(Boolean).map(Number).flatMap(p=>[p,...descendants(p)]);}catch{return[];}}
const report={runnerSha256:sha(fs.readFileSync(__filename)),fixtureSha256:sha(fs.readFileSync(path.join(__dirname,'fixtures/delegation-flow.json'))),node:process.version,source:{},cases:[],chunks:[],unexpected:[],errors:[],cleanup:{},buildId:fs.readFileSync(path.join(app,".next/BUILD_ID"),"utf8").trim()};
const oracleKit=sourceOracleKit(),calibrations={};
async function publicSnapshot(page){return page.evaluate(()=>{const snapshot=window.synthetic.oracleSnapshot();if(snapshot.view)return snapshot;
 let fiber=Object.entries(document.getElementById("delegate")??{}).find(([key])=>key.startsWith("__reactFiber$"))?.[1];for(;fiber;fiber=fiber.return)for(let hook=fiber.memoizedState;hook;hook=hook.next){const controller=hook.memoizedState?.current;if(controller?.getView&&controller?.approve)return{...snapshot,view:JSON.parse(JSON.stringify(controller.getView()))};}throw Error("INSTRUMENT_PUBLIC_CONTROLLER_MISSING");});}
async function observeUntil(read,predicate,ms,label){
 const start=performance.now();let value;do{value=await read();if(predicate(value))return{value,start,end:performance.now()};await new Promise(resolve=>setTimeout(resolve,20));}while(performance.now()-start<ms);
 const error=Error("INSTRUMENT_"+label);error.observation=value;throw error;
}
async function bindPublicController(page){await page.evaluate(()=>{let fiber=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))?.[1];for(;fiber;fiber=fiber.return)for(let h=fiber.memoizedState;h;h=h.next){const c=h.memoizedState?.current;if(c?.getView&&c?.approve){window.synthetic.oracleBind(c);window.synthetic.publicController=c;return;}}throw Error('INSTRUMENT_PUBLIC_CONTROLLER_MISSING');});}
async function armReadyContinuation(page,key,account,action){await page.evaluate(({key,account,action})=>{
 const s=window.synthetic,c=s.publicController,kit=window.syntheticOracleFactory();if(!c)throw Error("INSTRUMENT_READY_CONTROLLER_MISSING");
 const observer=kit.readyOnce(c,v=>v.phase==="ready"&&(!account||v.account===account),()=>{if(action==="cancel")c.cancel();else if(action){s.address=action.addressHex;s.utxo="82825820"+action.funding+"00825839"+action.addressHex+"1a05f5e100";}},()=>s.oracleSnapshot());
 s.sourceOracles.continuations[key]=observer.record;(s.oracleCleanups??=[]).push(()=>observer.stop());
 },{key,account,action});}
async function readyContinuation(page,key){return(await observeUntil(()=>page.evaluate(key=>window.synthetic.sourceOracles.continuations[key],key),r=>r?.fired===1&&!!r.continuation,10000,"READY_CONTINUATION_"+key)).value;}
function accountDomSnapshot(){
 const panel=document.getElementById("delegate"),card=panel?.querySelector("[data-wallet-card]"),buttons=card?[...card.querySelectorAll("button")].map(e=>e.textContent):[],review=card?.querySelector('[role="region"][aria-label="Delegation review"]');
 return{status:card?.querySelector('[role="status"]')?.textContent??null,address:card?.querySelector('[data-stake-address]')?.textContent??null,balance:card?.querySelector('[data-stake-balance]')?.textContent??null,
  review:!!review,confirm:buttons.includes("Confirm in wallet"),codes:review?[...review.querySelectorAll("code")].map(e=>e.textContent):[],delegate:buttons.includes("Delegate to EASY1"),checkStatus:buttons.includes("Check status"),
  thanks:!!card?.textContent.includes("Thank you for staking with EASY1."),text:card?.textContent??null};
}
async function armPublicInput(page,key,expected,expectedRewards=null){const beforeDom=await page.evaluate(accountDomSnapshot);await page.evaluate(({key,expected,expectedRewards,beforeDom})=>{
 const s=window.synthetic,c=s.publicController;if(!c)throw Error("INSTRUMENT_PUBLIC_INPUT_CONTROLLER_MISSING");const beforeRewards=s.sourceOracles.rewardReplies.at(-1)?.value??[],observer=window.syntheticOracleFactory().inputOnce(c,()=>s.oracleSnapshot()),r=observer.record;
 Object.assign(r,{key,expected,beforeDom,beforeRewards,expectedRewards:expectedRewards??beforeRewards,rewardStart:s.sourceOracles.rewardReplies.length});s.sourceOracles.inputs[key]=r;(s.oracleCleanups??=[]).push(()=>observer.stop());
 },{key,expected,expectedRewards,beforeDom});}
async function publicInput(page,key,record=null){const r=(await observeUntil(()=>page.evaluate(key=>{const s=window.synthetic,r=s.sourceOracles.inputs[key];return{...r,rewardReplies:s.sourceOracles.rewardReplies.slice(r.rewardStart)};},key),r=>r?.sawNull&&!!r.observed,10000,"PUBLIC_INPUT_PROGRESS_"+key)).value;
 return assertPublicInput(r,record);}
async function beginAccountStage(page,record,counts,key,domain,settledCalls){
 const beforeEntries=counts();assert.equal(beforeEntries.prepareCall,settledCalls,"INSTRUMENT_CLEAN_PRIOR_PREPARE_BASELINE_"+key);
 const beforeDom=await page.evaluate(accountDomSnapshot),id=key+":"+(record.stageOutcomes?.length??0)+":"+(record.stageBaselines?.length??0);
 const before=await page.evaluate(({id,domain})=>{const s=window.synthetic,observer=window.syntheticOracleFactory().watchStage(s.publicController,()=>s.oracleSnapshot());
  s.sourceOracles.stages??={};s.sourceOracles.stageStops??={};s.sourceOracles.stages[id]=observer.record;s.sourceOracles.stageStops[id]=()=>observer.stop();(s.oracleCleanups??=[]).push(()=>observer.stop());return observer.record.before;
 },{id,domain});
 const stage={id,key,domain,beforeEntries,beforeDom,before,clean:true};(record.stageBaselines??=[]).push(stage);return stage;
}
async function finishAccountStage(page,record,counts,stage,ms=40000){
 await page.evaluate(async id=>{const s=window.synthetic;await new Promise(resolve=>queueMicrotask(()=>{s.sourceOracles.stages[id].actionContinuation=s.oracleSnapshot();resolve();}));},stage.id);
 const observed=await observeUntil(async()=>{const pageReading=await page.evaluate(id=>({watch:window.synthetic.sourceOracles.stages[id],snapshot:window.synthetic.oracleSnapshot()}),stage.id),entries=counts();
  assert.deepEqual(pageReading.watch.errors,[],"INSTRUMENT_PUBLIC_STAGE_CALLBACK_"+stage.key);
  const delta=oracleKit.relative(entries,stage.beforeEntries),watch=pageReading.watch,snapshot=pageReading.snapshot;
  const preparation=oracleKit.preparation(snapshot.view,entries,stage.beforeEntries,{clean:stage.clean,direct:stage.domain==="preparation",before:stage.before.view,
   emittedTerminal:[watch.terminal,watch.preLease].some(value=>value?.view.phase===snapshot.view.phase),continuation:watch.actionContinuation});
  let outcome=null;
  if(oracleKit.needsPreparation(stage.domain,entries,stage.beforeEntries)){if(preparation.kind!=="pending"&&preparation.kind!=="unclean-baseline")outcome={snapshot,kind:preparation.kind};}
  else if(stage.domain==="failure"){if(watch.failure||watch.input)outcome={snapshot:watch.failure??watch.input,kind:"acquisition-outcome"};}
  else{const publication=oracleKit.ownedPublication(watch);if(publication)outcome={snapshot:publication,kind:"public-publication"};}
  return{...pageReading,entries,delta,preparation,outcome};
 },reading=>!!reading.outcome,ms,"OWNED_STAGE_OUTCOME_"+stage.key);
 const value=observed.value;stage.outcome=value.outcome;stage.entries=value.entries;stage.delta=value.delta;stage.watch=value.watch;
 await page.evaluate(id=>window.synthetic.sourceOracles.stageStops[id](),stage.id);
 (record.stageOutcomes??=[]).push({key:stage.key,domain:stage.domain,beforeEntries:stage.beforeEntries,before:stage.before,outcome:value.outcome,entries:value.entries,delta:value.delta,watch:value.watch,boundMs:ms});
 return{...value.outcome.snapshot,stageKey:stage.key,beforeDom:stage.beforeDom};
}
async function projectAccountDom(page,record,snapshot,key,ms=10000){
 const start=performance.now();let dom;for(;;){dom=await page.evaluate(accountDomSnapshot);if(oracleKit.carrier(snapshot.view,dom))break;
  if(performance.now()-start>=ms){(record.domProjections??=[]).push({key,snapshot,dom,matched:false});assert.fail("UI_CAPTURED_PROJECTION_"+key);}await new Promise(resolve=>setTimeout(resolve,20));
 }
 const after=await publicSnapshot(page),fields=["phase","message","account","stakeAddress","stakeBalance","stakingStatus","canReassess","review","txId","recovery"];
 const stable=fields.every(field=>JSON.stringify(snapshot.view[field])===JSON.stringify(after.view[field]));
 const changed=!!snapshot.beforeDom&&oracleKit.carrierChanged(snapshot.view,snapshot.beforeDom,dom),result={key,captured:snapshot,dom,after,stable,matched:true,carrierChanged:changed,
  claim:changed?"captured outcome has a changed positive DOM carrier":"consistent-after-observation; no new React commit witness"};
 (record.domProjections??=[]).push(result);assert(stable,"INSTRUMENT_PUBLIC_OUTCOME_CHANGED_DURING_DOM_"+key);return result;
}
async function retryDomAssertion(page,record,key,projection,assertions,ms=10000){
 const evidence={key,...oracleKit.negativeEvidence(projection),passed:null};(record.domNegativeResults??=[]).push(evidence);
 const start=performance.now();for(;;){try{await assertions();evidence.passed=true;evidence.dom=await page.evaluate(accountDomSnapshot);return;}catch(error){if(error.code!=="ERR_ASSERTION")throw error;if(performance.now()-start>=ms){Object.assign(evidence,{passed:false,dom:await page.evaluate(accountDomSnapshot),failure:failureText(error)});(record.domAssertionFailures??=[]).push(evidence);await assertions();throw error;}await new Promise(resolve=>setTimeout(resolve,20));}}
}
function calibrationBound(kind){const value=calibrations[kind];assert(value,"INSTRUMENT_CALIBRATION_MISSING_"+kind);return oracleKit.bound(value.durationMs);}
report.chunkIdentitySelfTest=chunkSelfTest;
report.accountCallers=accountCallerProof;
for(const name of ["controller","wallet-session","coordination","recovery-verifier","builder","guard","crypto","chain-context","wallet-codec","source-cbor","blockfrost-reader","provider-json","cbor","types","messages","submit-reply"]){const file=path.join(app,"src/lib/site/delegation",name+".ts");report.source[name]=fs.existsSync(file)?sha(fs.readFileSync(file)):null;}
report.source.DelegatePanel=(file=>fs.existsSync(file)?sha(fs.readFileSync(file)):null)(path.join(app,"src/components/site/DelegatePanel.tsx"));
for(const input of ["src/components/site/WalletPicker.tsx","src/components/site/SiteNav.tsx","src/components/site/EditorialPages.module.css","src/app/pool/page.tsx","src/app/page.tsx"]){const file=path.join(app,input);report.source[input]=fs.existsSync(file)?sha(fs.readFileSync(file)):null;}
// A crash outside the case loop still terminates owned children and leaves a partial report.
function crash(kind,error){if(report.crashed)return;report.crashed={kind,failure:failureText(error)};for(const pid of descendants(process.pid))try{process.kill(pid,"SIGKILL");}catch{}try{fs.writeFileSync(path.join(output,"report.json"),JSON.stringify(report,null,2));}catch{}process.exit(1);}
process.on("unhandledRejection",error=>crash("unhandledRejection",error));process.on("uncaughtException",error=>crash("uncaughtException",error));
report.lock=sha(fs.readFileSync(path.join(app,"package-lock.json")));report.dependencies=Object.fromEntries(["@evolution-sdk/evolution/TransactionBody","@evolution-sdk/evolution/Certificate","@noble/hashes/blake2.js"].map(name=>[name,sha(fs.readFileSync(require.resolve(name)))]));
if(options.calibration)try{loadCalibrations(options.calibration,report,calibrations);}catch(error){throw Error("INSTRUMENT_CALIBRATION_DATA "+failureText(error));}
if(options.case==="account-prepare-fresh")calibrationBound("Q");
async function pickWallet(target,keyboard=false){
 const entry=target.getByRole("button",{name:/^(Connect wallet|Change wallet)$/});
 await entry.waitFor();assert.equal(await entry.count(),1,"STRICT_PICKER_SINGLE_ENTRY");await entry.click();
 const dialog=target.getByRole("dialog",{name:"Choose a wallet",exact:true});await dialog.waitFor();const select=dialog.locator('[data-wallet-id="synthetic"]');assert.equal(await select.count(),1,"STRICT_PICKER_SYNTHETIC_ROW");
 if(keyboard){await select.focus();assert.equal(await select.evaluate(e=>document.activeElement===e),true,"KEYBOARD_CONNECT_FOCUS");await target.keyboard.press("Enter");}else await select.click();
}
async function saveIdentity(page){await page.evaluate(()=>{
 const find=()=>{let f=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))?.[1];for(;f;f=f.return)for(let h=f.memoizedState;h&&typeof h==='object'&&'next' in h;h=h.next){const c=h.memoizedState?.current;if(c?.getView&&c?.approve)return c;}return null;};
 const c=find();window.syntheticIdentity={document:document,controller:c,review:c?.getView().review,token:crypto.randomUUID()};window.syntheticIdentityRead=()=>{const current=find(),saved=window.syntheticIdentity;return {document:!!saved&&saved.document===document,controller:!!saved?.controller&&current===saved.controller,review:!!saved?.review&&current?.getView().review===saved.review,phase:current?.getView().phase,token:saved?.token??null};};
 });}
async function assertIdentity(page,record){const reading=await page.evaluate(()=>window.syntheticIdentityRead?.()??{document:false,controller:false,review:false,phase:null,token:null});(record.identityReadings??=[]).push(reading);assert.equal(reading.document,true,"DOCUMENT_LIFETIME_RETAINED");assert(reading.controller&&reading.review&&reading.phase==='review',"CONTROLLER_REVIEW_RETAINED");}
// The DOM's cached fiber is only a HostRoot anchor. Props come exclusively from the current tree's descent path.
function currentPoolFactsSample(reset){
 const fail=code=>{throw Error('CURRENT_POOL_FACTS_'+code);},own=(p,k)=>Object.prototype.hasOwnProperty.call(p,k);
 const elements=document.querySelectorAll('#delegate .pool-data'),delegate=document.getElementById('delegate');
 if(elements.length!==1||!delegate)fail('DOM_AMBIGUOUS');const element=elements[0];
 const cached=Object.entries(element).find(([key])=>key.startsWith('__reactFiber$'))?.[1];
 if(!cached)fail('FIBER_MISSING');let anchor=cached;const anchors=new Set();
 while(anchor.tag!==3){if(anchors.has(anchor)||anchors.size>=256||!anchor.return)fail('ROOT_ANCHOR');anchors.add(anchor);anchor=anchor.return;}
 const root=anchor.stateNode?.current;if(!root||root.tag!==3||root.stateNode!==anchor.stateNode||root.stateNode.current!==root)fail('ROOT_CURRENT');
 const stack=[{fiber:root,path:[]}],seen=new Set(),matches=[];let visited=0;
 while(stack.length){const {fiber,path}=stack.pop();if(seen.has(fiber)||++visited>50000||path.length>256)fail('TRAVERSAL_BOUND');seen.add(fiber);
  const descent=path.concat(fiber);if(fiber.stateNode===element)matches.push(descent);
  const siblings=new Set();for(let child=fiber.child;child;child=child.sibling){if(siblings.has(child)||siblings.size>=50000)fail('SIBLING_BOUND');siblings.add(child);stack.push({fiber:child,path:descent});}
 }
 if(matches.length!==1)fail('HOST_AMBIGUOUS');const path=matches[0],host=path.at(-1),boundary=path.findIndex(f=>f.stateNode===delegate);
 if(host.tag!==5||boundary<0||boundary>=path.length-1||path[0]!==root||root.stateNode.current!==root)fail('CURRENT_PATH');
 const hasProps=f=>(f.tag===0||f.tag===15)&&typeof f.type==='function'&&f.memoizedProps&&own(f.memoizedProps,'snapshot')&&own(f.memoizedProps,'renderedAt');
 const owners=path.slice(boundary+1,-1).filter(hasProps);if(owners.length!==1)fail('OWNER_AMBIGUOUS');const owner=owners[0],props=owner.memoizedProps;
 if(!Number.isSafeInteger(props.renderedAt)||props.renderedAt<0||!props.snapshot||typeof props.snapshot!=='object')fail('DIRECT_PROPS');
 const stamp=f=>hasProps(f)&&Number.isSafeInteger(f.memoizedProps.renderedAt)?f.memoizedProps.renderedAt:null;
 let cachedStamp=null,cachedDepth=0;const cachedSeen=new Set();for(let f=cached;f&&cachedDepth<256;f=f.return,cachedDepth++){if(cachedSeen.has(f))break;cachedSeen.add(f);if(hasProps(f)){cachedStamp=stamp(f);break;}}
 if(reset)window.syntheticRscFactsElement=element;
 return {renderedAt:props.renderedAt,current:stamp(owner),alternate:stamp(owner.alternate??{}),cached:cachedStamp,
  currentRoot:true,rootTag:root.tag,rootIsAnchor:root===anchor,hostIsCached:host===cached,ownerDepth:path.indexOf(owner),hostDepth:path.length-1,delegateDepth:boundary,
  pathTags:path.map(f=>f.tag),visited,freshDomLookup:true,elementChanged:window.syntheticRscFactsElement!==element,busy:element.getAttribute('aria-busy')};
}
// Only an active review-navigation observer receives Node fetch metadata. The original promise, arguments and rejection pass through unchanged.
function observedFetch(...args){
 if(!poolRequestObservers.size)return fetch(...args);
 const listeners=[...poolRequestObservers],note=(observer,work)=>{try{return work();}catch(error){(observer.state.observationErrors??=[]).push(String(error));return null;}},tickets=listeners.map(observer=>note(observer,()=>observer.nodeStart(args)));
 let result;try{result=fetch(...args);}catch(error){listeners.forEach((observer,i)=>note(observer,()=>observer.nodeEnd(tickets[i],null,error)));throw error;}
 result.then(response=>listeners.forEach((observer,i)=>note(observer,()=>observer.nodeEnd(tickets[i],response,null))),error=>listeners.forEach((observer,i)=>note(observer,()=>observer.nodeEnd(tickets[i],null,error))));return result;
}
function observePoolRequests(page,origin,record){
 const state=record.poolRequests={requests:[],mountAt:performance.now(),origin},requests=new Map();let active=true,sequence=0;
 const relevant=url=>{try{const u=new URL(url);return u.origin===origin&&u.pathname==='/pool';}catch{return false;}};
 const describe=(url,method,headers,source)=>{const prefetch=('next-router-prefetch' in headers)||/prefetch/i.test((headers.purpose??'')+' '+(headers['sec-purpose']??''));
  const item={id:++sequence,url,method,headers,origin:source,rsc:headers.rsc==='1',prefetch,document:false,startedAt:performance.now(),observedEpoch:Date.now(),startEpoch:null,status:null,terminal:null,finished:{kind:'pending'}};state.requests.push(item);return item;};
 const start=request=>{if(!active||!relevant(request.url()))return;const item=describe(request.url(),request.method(),request.headers(),'browser');item.document=request.isNavigationRequest();item.resourceType=request.resourceType();requests.set(request,item);};
 const response=response=>{const item=requests.get(response.request());if(!active||!item)return;item.status=response.status();item.responseAt=performance.now();item.responseEpoch=Date.now();item.timing=response.request().timing();item.startEpoch=item.timing.startTime;
  // Completion is diagnostic only. A pending/error result cannot supply the applied-props witness.
  Promise.resolve().then(()=>active?response.finished():undefined).then(value=>{if(active)item.finished=value===null?{kind:'null'}:{kind:'error',value:String(value)};},error=>{if(active)item.finished={kind:'rejected',value:String(error)};});};
 const end=kind=>request=>{const item=requests.get(request);if(!active||!item)return;item.terminal=kind;item.endAt=performance.now();item.failure=request.failure();item.timing=request.timing();item.startEpoch=item.timing.startTime;};
 const finished=end('requestfinished'),failed=end('requestfailed');
 const observer={state,windowStart:()=>{state.boundary=performance.now();state.boundaryEpoch=Date.now();},nodeStart:args=>{if(!active)return null;const input=args[0],init=args[1],url=typeof input==='string'||input instanceof URL?String(input):input.url;if(!relevant(url))return null;
   const headers=Object.fromEntries(new Headers(init?.headers??input?.headers));const item=describe(url,init?.method??input?.method??'GET',headers,'node');item.startEpoch=item.observedEpoch;return item;},
  nodeEnd:(item,response,error)=>{if(!active||!item)return;item.status=response?.status??null;item.endAt=performance.now();item.terminal=error?'node-fetch-rejected':'node-fetch-response';item.failure=error?String(error):null;item.finished={kind:'body-unobserved'};},
  stop:()=>{if(!active)return;active=false;page.off('request',start);page.off('response',response);page.off('requestfinished',finished);page.off('requestfailed',failed);poolRequestObservers.delete(observer);state.observersRemoved=true;}};
 page.on('request',start);page.on('response',response);page.on('requestfinished',finished);page.on('requestfailed',failed);poolRequestObservers.add(observer);return observer;
}
async function appliedPoolRefresh(page,record,observer){
 const state=record.rscRefresh={verdict:'IN_PROGRESS',stage:'prior-settle',totalBudgetMs:15000,priorBudgetMs:5000,toleranceMs:5,requests:observer.state.requests,samples:[]},file=path.join(output,'review-navigation-rsc.json');
 const persist=()=>fs.writeFileSync(file,JSON.stringify(state,null,2)),mark=stage=>{state.stage=stage;persist();};
 const instrument=code=>{const error=Error('RSC_INSTRUMENT_'+code);error.instrument=true;return error;};
 async function bounded(promise,ms,code){let timer;try{return await Promise.race([Promise.resolve(promise),new Promise((_,reject)=>{timer=setTimeout(()=>reject(instrument(code)),Math.max(1,ms));})]);}finally{clearTimeout(timer);}}
 const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)),epoch=value=>Number.isFinite(value)&&value>=0&&Math.abs(value-Date.now())<60000;
 const sample=async deadline=>{if(observer.state.observationErrors?.length)throw instrument('NODE_OBSERVATION');const reading=await bounded(page.evaluate(currentPoolFactsSample,false),deadline-performance.now(),'APPLIED_PROPS_TIMEOUT');reading.sampleAt=performance.now();reading.sampleEpoch=Date.now();if(!Number.isSafeInteger(reading.renderedAt)||reading.renderedAt<0||!reading.currentRoot)throw instrument('CURRENT_PROPS_INVALID');return reading;};
 let deadline=performance.now()+state.priorBudgetMs;
 try{
  let stable=null;for(;;){const reading=await sample(deadline),unsettled=state.requests.some(item=>!item.terminal);
   if(!unsettled&&reading.busy==='false'){if(stable&&stable.renderedAt===reading.renderedAt&&reading.sampleAt-stable.sampleAt>=20){state.priorStable=[stable,reading];break;}if(!stable||stable.renderedAt!==reading.renderedAt)stable=reading;}else stable=null;
   if(performance.now()>=deadline)throw instrument('PRIOR_SETTLE_TIMEOUT');await bounded(pause(25),deadline-performance.now(),'PRIOR_SETTLE_TIMEOUT');
  }
  state.priors=state.requests.map(item=>({...item,settledBeforeTrigger:!!item.terminal}));observer.windowStart();state.boundary=observer.state.boundary;state.boundaryEpoch=observer.state.boundaryEpoch;
  state.before=await bounded(page.evaluate(currentPoolFactsSample,true),1000,'BEFORE_PROPS_TIMEOUT');state.beforeSampleAt=performance.now();state.beforeSampleEpoch=Date.now();
  if(!Number.isSafeInteger(state.before.renderedAt)||state.before.renderedAt<0||!state.before.currentRoot)throw instrument('BEFORE_PROPS_INVALID');
  mark('trigger');state.triggerAt=performance.now();deadline=state.triggerAt+state.totalBudgetMs;state.mountToTriggerMs=state.triggerAt-observer.state.mountAt;
  state.triggerEpoch=Date.now();
  await bounded(page.evaluate(()=>{window.synthetic.clockDeltaMs+=30001;document.dispatchEvent(new Event('visibilitychange'));}),deadline-performance.now(),'TRIGGER_TIMEOUT');
  mark('applied-props');for(;;){
   const windowRequests=state.requests.filter(item=>item.startedAt>=state.boundary);
   if(windowRequests.length>1)throw instrument('REQUEST_COMPETING');
   const item=windowRequests[0];if(item){
    state.selectedRequestId=item.id;
    if(item.origin!=='browser'||item.method!=='GET'||!item.rsc||item.prefetch||item.document||item.startedAt<state.triggerAt)throw instrument('REQUEST_NOT_OWNED');
    if(item.status!==null&&item.status!==200)throw instrument('RESPONSE_STATUS');
    if(item.status===200){
     if(!epoch(state.triggerEpoch)||!epoch(item.startEpoch)||item.startEpoch<state.triggerEpoch-state.toleranceMs)throw instrument('REQUEST_CLOCK');
     const reading=await sample(deadline);if(state.samples.length<5)state.samples.push(reading);state.latestSample=reading;persist();
     if(reading.renderedAt>state.before.renderedAt&&reading.renderedAt>=Math.floor(item.startEpoch)-state.toleranceMs&&reading.sampleAt>item.startedAt){
      if(!epoch(reading.renderedAt))throw instrument('SERVER_CLOCK');state.after=reading;
      if(state.requests.filter(item=>item.startedAt>=state.boundary).length!==1)throw instrument('REQUEST_COMPETING');
      state.verdict='APPLIED';state.elapsedMs=performance.now()-state.triggerAt;state.transport={terminal:item.terminal,finished:{...item.finished},failure:item.failure??null};mark('applied');
      record.appliedRsc={url:item.url,status:item.status,requestId:item.id,before:state.before.renderedAt,after:reading.renderedAt,transport:state.transport};return record.appliedRsc;
     }
    }
   }
   if(!item&&performance.now()-state.triggerAt>=5000)throw instrument('REQUEST_MISSING');
   if(performance.now()>=deadline)throw instrument('APPLIED_PROPS_TIMEOUT');await bounded(pause(50),deadline-performance.now(),'APPLIED_PROPS_TIMEOUT');
  }
 }catch(error){state.verdict='INCONCLUSIVE';state.failure=failureText(error);mark('diagnostics');
  const capture=async(label,work)=>{try{state[label]=await bounded(work(),1000,'DIAGNOSTIC_TIMEOUT');}catch(diagnostic){state[label]={failure:failureText(diagnostic)};}persist();};
  await Promise.all([capture('identity',()=>page.evaluate(()=>window.syntheticIdentityRead?.()??null)),capture('dom',()=>page.content().then(html=>{fs.writeFileSync(path.join(output,'rsc-failure.html'),html);return {saved:true};})),capture('screenshot',()=>page.screenshot({path:path.join(output,'rsc-failure.png'),timeout:900}).then(()=>({saved:true})))]);mark('inconclusive');throw error.instrument?error:instrument('OBSERVATION '+failureText(error));
 }finally{observer.stop();state.observersRemoved=true;persist();}
}

async function noInvitation(page,label,record,beforeDom=null,projection=null){
 if(!projection){const snapshot=await publicSnapshot(page);snapshot.beforeDom=beforeDom;
  if(label==="REVIEW")projection=await projectAccountDom(page,record,snapshot,"invitation-"+label);
  else{const dom=await page.evaluate(accountDomSnapshot);projection={key:"invitation-"+label,captured:snapshot,dom,matched:oracleKit.carrier(snapshot.view,dom),carrierChanged:false,claim:"consistency observation without an owned action baseline"};(record.domProjections??=[]).push(projection);}
 }
 await retryDomAssertion(page,record,"invitation-"+label,projection,async()=>{
  for(const text of ["You’re missing out on staking rewards. Delegate to EASY1 to start staking.","Stake with EASY1 and support Giovanni’s work."])
   assert.equal(await page.locator("#delegate").getByText(text,{exact:true}).count(),0,"NO_INVITATION_"+label);
 });
}
async function main(){
 const port=await freePort(),origin="http://127.0.0.1:"+port,env={PATH:path.dirname(process.execPath)+":/usr/bin:/bin",HOME:output,TMPDIR:output,NEXT_TELEMETRY_DISABLED:"1",NODE_OPTIONS:"--require="+options.preload};
 let server,browser,serverChildren=[],failure;const pending=[];report.port=port;
 try{
  const log=fs.openSync(path.join(output,"server.log"),"w");server=spawn(process.execPath,[path.join(app,"node_modules/next/dist/bin/next"),"start","--hostname","127.0.0.1","--port",String(port)],{cwd:app,env,stdio:["ignore",log,log]});fs.closeSync(log);report.serverPid=server.pid;
  let ready=false;for(let i=0;i<120;i++){assert.equal(server.exitCode,null,"SERVER_EXIT");try{const r=await observedFetch(origin+"/pool");if(r.status===200){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}assert(ready,"SERVER_READY");
  const {chromium}=require(options.playwright);const executable=options.chromium;
  report.tools={playwright:options.playwright,playwrightPackageSha256:sha(fs.readFileSync(playwrightMetadata)),chromium:executable};
  report.chromium={path:executable,sha256:sha(fs.readFileSync(executable))};browser=await chromium.launch({executablePath:executable,headless:true,env:{PATH:env.PATH,HOME:output,TMPDIR:process.env.TMPDIR},args:["--no-sandbox","--disable-background-networking","--disable-component-update","--no-first-run"]});report.chromium.version=browser.version();
  report.chromium.pids=descendants(process.pid).filter(pid=>pid!==server.pid&&!descendants(server.pid).includes(pid));
  for(const name of options.case?[options.case]:options.cases==="all"?fixture.allCases:fixture.firstCases){
   const record={name,layout:{samples:[]},http:[],posts:[],signatures:[],tripwires:[],errors:[],routeHandlerErrors:[],chunkReadErrors:[],chunkIdentityFailures:[],chunkReadsAbandonedAtClose:0};report.cases.push(record);const caseReads=[];
   // Route-handler page actions may race case teardown; record their failures instead of throwing.
   const routeStep=async step=>{try{await step();}catch(error){record.routeHandlerErrors.push(String(error?.message??error).split("\n")[0]);}};const s=scenario(name!=="unregistered"),golden=vectors.find(v=>v.registered===(name!=="unregistered"));
   // Status reads for the submitted ID: 404 unless the case's plan includes it; an included transaction is one coherent synthetic chain point.
   const plan=fixture.statusPlans[name]||{notFound:null},otherPool=raw.poolBech32(chain.otherHash),st={lookups:0,inclusion:null,lastTip:null,pinned:null,cborReads:0,historyReads:0,reloaded:false,trace:[],consumed:null,rowsServed:[],holdRows:false,found:false,finalReadDiagnostic:null,finalReadError:null,finalReadBinding:null},NOT_FOUND=Symbol("404");
   // Another tab's pending record and a second operation's transaction are not on chain: their status lookups answer 404.
   const unseen=new Set([plan.otherTab&&"/txs/"+fixture.otherTabRecord.txId,plan.secondOperation&&"/txs/"+fixture.secondOperation.txId].filter(Boolean));
   const statusPath=p=>p==="/txs/"+golden.txId||p.startsWith("/txs/"+golden.txId+"/")||!!st.inclusion&&(p==="/blocks/"+st.inclusion.hash||plan.lag&&p==="/accounts/"+account+"/delegations");
   function include(){
    const t=st.lastTip;let slot=BigInt(t.slot)-2n,height=slot-100000000n,hash=id(Number(slot));
    if(plan.above){slot=BigInt(t.slot)+1n;height=slot-100000000n;hash=id(Number(slot));}
    if(plan.fork){st.pinned=t;slot=BigInt(t.slot)-5n;height=BigInt(t.height);hash="f0".repeat(32);}
    // Later fork: the inclusion sits 10 slots back; a later delegation elsewhere is in a different block at the same height, 5 slots on.
    if(plan.laterFork||plan.laterHashReuse){slot=BigInt(t.slot)-10n;height=slot-100000000n;hash=id(Number(slot));}
    // Tip hash reuse: T2 is pinned two slots above T1 and the inclusion block reports T2's hash 5 slots and 5 heights lower.
    if(plan.tipHashReuse){slot=BigInt(st.pinned.slot)-5n;height=slot-100000000n;hash=st.pinned.hash;}
    // T1 hash reuse: T2 is pinned two slots above T1 and the inclusion block reports T1's hash 5 slots and 5 heights lower.
    if(plan.t1HashReuse){slot=BigInt(t.slot)-5n;height=slot-100000000n;hash=t.hash;}
    // Dismissal cases may place the inclusion at a fixed slot (TTL-10: landed before expiry behind a lagging index).
    if(st.inclusionSlot!==undefined){slot=st.inclusionSlot;height=slot-100000000n;hash=id(Number(slot));}
    const time=(1596059091000+Number(slot-4492800n)*1000)/1000,acc=s.routes.get("/accounts/"+account);st.inclusion={slot:Number(slot),height:Number(height),time,hash,index:0};
    acc.pool_id=plan.unreconciled?otherPool:chain.poolId;acc.active=true;
    st.ownHistory={active_epoch:666,tx_hash:golden.txId,amount:"100000000",pool_id:chain.poolId,tx_slot:Number(slot),block_time:time,block_height:Number(height)};
    if(!plan.lag)s.routes.get("/accounts/"+account+"/delegations").push(st.ownHistory);
    // Later hash reuse: the later delegation elsewhere reports the inclusion block's hash at another index, 5 slots and 5 heights on.
    // Later tip fork: T2 is pinned two slots above T1; the later delegation elsewhere is at T2's height in another block, one slot below T2 (above T1).
    if(plan.laterOther||plan.laterFork||plan.laterHashReuse||plan.laterTipFork){const later=id(0x5a5a),q=plan.laterFork?{...point(slot+5n),block_height:Number(height)}:plan.laterHashReuse?{...point(slot+5n),block:hash,index:1}:plan.laterTipFork?{...point(BigInt(st.pinned.slot)-1n),block_height:st.pinned.height}:point(slot+1n);s.txs[later]={hash:later,valid_contract:true,...q,stake_cert_count:0,delegation_count:1,pool_update_count:0,pool_retire_count:0};
     s.routes.set(`/txs/${later}/delegations`,[{cert_index:0,index:0,address:account,pool_id:otherPool,active_epoch:667}]);
     s.routes.get("/accounts/"+account+"/delegations").push({active_epoch:667,tx_hash:later,amount:"100000000",pool_id:otherPool,tx_slot:q.slot,block_time:q.block_time,block_height:q.block_height});acc.pool_id=otherPool;}
   }
   function statusValue(p){
    const tx=golden.txId;
    if(p==="/txs/"+tx){
     st.lookups++;
     if(!st.inclusion){if(!st.found&&(plan.notFound===null||name==="check-status-after-reload"&&!st.reloaded||st.lookups<=plan.notFound)){st.trace.push({lookup:st.lookups,found:false});return NOT_FOUND;}include();}
     st.trace.push({lookup:st.lookups,found:true});const i=st.inclusion;
     return{hash:tx,block:i.hash,block_height:i.height,block_time:i.time,slot:i.slot,index:i.index,output_amount:[{unit:"lovelace",quantity:golden.change}],fees:golden.fee,deposit:golden.deposit,size:golden.signedSize,
      invalid_before:null,invalid_hereafter:golden.ttl,utxo_count:2,withdrawal_count:0,mir_cert_count:0,delegation_count:1,stake_cert_count:golden.registered?0:1,pool_update_count:0,pool_retire_count:0,asset_mint_or_burn_count:0,redeemer_count:0,valid_contract:true,treasury_donation:"0"};
    }
    if(!st.inclusion)return NOT_FOUND;
    st.trace.push({lookup:st.lookups,path:p.replace(tx,"{tx}")});const i=st.inclusion;
    if(p===`/txs/${tx}/cbor`){st.cborReads++;if((plan.lag||st.lagCbor)&&st.cborReads===1)return NOT_FOUND;const sig=record.signatures[0];return{cbor:plan.wrongBody?"84"+golden.bodyHex.replace("021a0002a389","021a0002a38a")+sig.witness+"f5f6":sig.signedHex};}
    if(p===`/txs/${tx}/delegations`)return[{index:0,cert_index:0,address:account,pool_id:chain.poolId,active_epoch:666}];
    if(p===`/txs/${tx}/stakes`)return[{cert_index:0,address:account,registration:true}];
    if(p==="/blocks/"+i.hash)return{time:i.time,height:i.height,hash:i.hash,slot:i.slot,epoch:664,epoch_slot:(i.slot-4492800)%432000,slot_leader:chain.poolId,size:1024,tx_count:1,output:"100000000",fees:golden.fee,
     block_vrf:"vrf_vk1"+"q".repeat(58),op_cert:"ab".repeat(32),op_cert_counter:"1",previous_block:id(i.slot-1),next_block:null,confirmations:st.lastTip.height-i.height};
    if(p==="/accounts/"+account+"/delegations"){st.historyReads++;const rows=s.routes.get(p);return st.historyReads===1?rows:[...rows,st.ownHistory];}
    return undefined;
   }
   if(["already-EASY1","stake-easy1","stake-other","account-automatic-cadence","account-automatic-return-A"].includes(name)){
    s.txs[chain.registrationId].delegation_count=1;
    s.routes.set(`/txs/${chain.registrationId}/delegations`,[{cert_index:0,index:0,address:account,pool_id:chain.poolId,active_epoch:666}]);
    s.routes.set("/accounts/"+account+"/delegations",[{...s.history(chain.registrationId),pool_id:chain.poolId,amount:"0",active_epoch:666}]);s.routes.get("/accounts/"+account).pool_id=chain.poolId;
   }
   if(name==="stake-other"){
    for(const r of s.routes.get(`/txs/${chain.registrationId}/delegations`))r.pool_id=otherPool;
    for(const r of s.routes.get("/accounts/"+account+"/delegations"))r.pool_id=otherPool;
    s.routes.get("/accounts/"+account).pool_id=otherPool;
   }
   if(name==="stake-zero")s.routes.get("/accounts/"+account).controlled_amount="0";
   if(name==="stake-large")s.routes.get("/accounts/"+account).controlled_amount="9007199254740993";
   if(name==="stake-null")delete s.routes.get("/accounts/"+account).controlled_amount;
   if(name==="stake-malformed")s.routes.get("/accounts/"+account).controlled_amount="01";
   if(name==="contradictory-account")s.routes.get("/accounts/"+account).registered=false;
   // provider-malformed: the account answer carries a number where the stake address belongs, so the source refuses at connect with RESPONSE.
   if(name==="provider-malformed")s.routes.get("/accounts/"+account).stake_address=5;
   if(name==="pool-ineligible")s.routes.set("/pools/retiring",[{pool_id:chain.poolId,epoch:666}]);
   // One input below fee plus minimum change, identical in the wallet CBOR and the provider rows.
   if(name==="insufficient-funds"){const amount=[{unit:"lovelace",quantity:fixture.insufficientFundsLovelace}];s.routes.get("/addresses/"+address+"/utxos")[0].amount=amount;s.routes.get(`/txs/${chain.fundingId}/utxos`).outputs[0].amount=clone(amount);}
   const accountCase=name.startsWith("account-")&&name!=="account-change",alternate={credential:chain.otherHash,addressHex:chain.addressHex.slice(0,58)+chain.otherHash,account:raw.stakeBech32(chain.otherHash),funding:id(0x7979),registration:id(0x7878)};
   if(accountCase){const swaps=[[chain.addressHex,alternate.addressHex],[address,raw.addressBech32(alternate.addressHex)],[account,alternate.account],[chain.fundingId,alternate.funding],[chain.registrationId,alternate.registration]].sort((a,b)=>b[0].length-a[0].length),sub=value=>{let t=JSON.stringify(value);for(const [a,b] of swaps)t=t.split(a).join(b);return JSON.parse(t);};const other=scenario(true);for(const [p,value] of other.routes){const q=sub(p);if(q!==p)s.routes.set(q,sub(value));}for(const [hash,value] of Object.entries(other.txs)){const h=sub(hash);if(h!==hash)s.txs[h]=sub(value);}s.routes.get("/accounts/"+alternate.account).controlled_amount="2340000";}
   st.accountFailure=accountCase&&(name.includes("quiet")||name.includes("deliberate")||name.includes("click")||name.includes("summary")||name.includes("storage")||["account-prepare-fresh","account-post-show-cancel"].includes(name))?"TRANSPORT":null;
   if(name.startsWith("account-family-"))st.accountFailure=name.slice("account-family-".length);
   if(name==="account-excluded-parameters")s.routes.get("/epochs/664/parameters").protocol_major_ver=12;
   if(name.startsWith("account-hard-ineligible"))s.routes.set("/pools/retiring",[{pool_id:chain.poolId,epoch:666}]);
   const pageOrigin=["approved-origin","hint-approved"].includes(name)?"https://easy1staking.com":["preview-origin","hint-preview"].includes(name)?"https://preview.easy1staking.com":origin;
   const context=await browser.newContext({viewport:{width:["hint-desktop","hint-wide-touch"].includes(name)?1440:360,height:800},hasTouch:name.startsWith("hint-")&&!["hint-desktop","hint-narrow-nontouch"].includes(name),serviceWorkers:"block"});let page,primary,closing=false,onResponse,poolObserver,accountObserver;try{
    // Page-side 360 px layout samples arrive here from every page of the context, across navigations and reloads.
    await context.exposeFunction("syntheticLayout",sample=>{record.layout.samples.push(sample);});
    await context.exposeFunction("syntheticSign",unsigned=>{
     const tips=record.http.filter(x=>x.path==="/blocks/latest");assert(tips.length>=6,"SOURCE_ASSESSMENTS");assert.equal(tips[2].slot,Number(baseSlot),"ORIGINAL_CONSTRUCTION_SLOT");
     const second=!!plan.secondOperation&&record.signatures.length===1,expectedBody=second?fixture.secondOperation.bodyHex:golden.bodyHex,expectedId=second?fixture.secondOperation.txId:golden.txId;assert.equal(pythonHash(expectedBody),expectedId,"LITERAL_GOLDEN_ID");
     assert.equal(unsigned,"84"+expectedBody+"a0f5f6","EXACT_REVIEWED_UNSIGNED_WRAPPER");
     let witness="a10082"+signers.map(key=>"825820"+key.publicHex+"5840"+crypto.sign(null,Buffer.from(expectedId,"hex"),key.privateKey).toString("hex")).join("");
     if(name==="partial-witness")witness="a10081"+witness.slice(6,208);
     if(name==="foreign-witness")witness=witness.replace(signers[0].publicHex,"ab".repeat(32));
     if(name==="invalid-signature")witness=witness.slice(0,-2)+(witness.endsWith("00")?"01":"00");
     record.signatures.push({bodyHex:expectedBody,txId:expectedId,unsigned,fee:golden.fee,deposit:golden.deposit,witness,signedHex:"84"+expectedBody+witness+"f5f6"});return witness;
    });
    const installPageInputs=({baseTime,chain,mode,delay,pendingRecord})=>{
     const NativeDate=Date,realStart=NativeDate.now();class ObservedDate extends NativeDate{constructor(...args){if(args.length)super(...args);else super(baseTime+NativeDate.now()-realStart+(window.synthetic?.clockDeltaMs||0));}static now(){return baseTime+NativeDate.now()-realStart+(window.synthetic?.clockDeltaMs||0);}}window.Date=ObservedDate;
     const state=window.synthetic={realStart,submitDispatches:0,enableCalls:0,signCalls:0,replyAt:null,signAt:null,mode,release:null,tripwires:[],postReadIndex:0,clockDeltaMs:0,network:mode==="wrong-network"?0:1,address:mode==="unsupported-account"?"61"+"aa".repeat(28):chain.addressHex,utxo:"82825820"+chain.fundingId+"00825839"+chain.addressHex+(mode==="insufficient-funds"?"1a0007a120":"1a05f5e100")};
     const oracle=state.sourceOracles={document:crypto.randomUUID(),documentReference:document,boundaries:[],finalReads:[],continuations:{},inputs:{},rewardReplies:[]},kit=window.syntheticOracleFactory();let publicController=null;
     state.oracleBind=controller=>{publicController=controller;};
     state.oracleSnapshot=()=>({view:publicController?JSON.parse(JSON.stringify(publicController.getView())):null,page:{providerGets:state.providerGets??0,enableCalls:state.enableCalls,walletReads:state.walletReads??0,signCalls:state.signCalls,submitDispatches:state.submitDispatches},at:performance.now(),document:oracle.document});
     state.oracleAction=kind=>{const b=oracle.active;if(b&&b.actionAt===null){b.actionAt=performance.now();b.actionKind=kind;}};
     const oracleClick=event=>{const b=oracle.active;if(b&&event.target.closest(b.selector))state.oracleAction("click");};document.addEventListener("click",oracleClick,true);
     const oracleDetach=new MutationObserver(()=>{const b=oracle.active;if(b?.dispose&&b.detachAt===null&&!document.getElementById("delegate"))b.detachAt=performance.now();});oracleDetach.observe(document,{childList:true,subtree:true});
     state.oracleCleanups=[()=>{document.removeEventListener("click",oracleClick,true);oracleDetach.disconnect();}];
     if(mode.startsWith("stake-")||mode.startsWith("account-")){state.copies=[];Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async value=>{if(state.copyFails)throw Error("SYNTHETIC_COPY_FAILURE");state.copies.push(value);}}});}
     const nativeGet=Storage.prototype.getItem,nativeSet=Storage.prototype.setItem,nativeRemove=Storage.prototype.removeItem;let submittingReads=0;
     // Page-level dispatches accumulate across navigations and reloads of this tab through native session storage.
     try{state.submitDispatches=Number(nativeGet.call(sessionStorage,"synthetic:submitDispatches")||0);}catch{}
     if(mode==="locks-unavailable")Object.defineProperty(navigator,'locks',{value:undefined});
     if(mode==="final-barrier-expiry"){const verify=crypto.subtle.verify.bind(crypto.subtle);state.verifyJumps=0;state.verifyJumpMs=0;crypto.subtle.verify=async(...args)=>{const result=await verify(...args);if(state.replyAt!==null){state.clockDeltaMs+=1500;state.verifyJumps++;state.verifyJumpMs+=1500;}return result;};}
     // Retry in-flight cases: one crypto verify continuation after the harness sets holdVerify waits for releaseVerify (browser test input).
     if(mode.startsWith("retry-inflight-")){const verify=crypto.subtle.verify.bind(crypto.subtle);crypto.subtle.verify=async(...args)=>{if(state.holdVerify){state.holdVerify=false;state.verifyHeldAt=Date.now();await new Promise(r=>{state.releaseVerify=r;});state.verifyReleasedAt=Date.now();}return verify(...args);};}
     if(mode==="same-account-postreply-focus"){const verify=crypto.subtle.verify.bind(crypto.subtle);crypto.subtle.verify=async(...args)=>{state.verifying=true;const result=await verify(...args);await new Promise(r=>setTimeout(r,300));return result;};}
     Storage.prototype.setItem=function(key,value){
      if(mode==="storage-unavailable"||mode==="storage-prepare-fail"&&String(value).includes('"stage":"prepared"'))throw Error("SYNTHETIC_PRIVATE_CANARY");
      return nativeSet.call(this,key,value);
     };
     Storage.prototype.getItem=function(key){const value=nativeGet.call(this,key);
      if(key==="easy1staking:delegation-recovery"&&value?.includes('"stage":"prepared"')&&mode==="storage-readback-fail")return null;
      if(key==="easy1staking:delegation-recovery"&&value?.includes('"stage":"submitting"')&&["storage-final-loss","storage-final-replaced"].includes(mode)&&++submittingReads===1){
       if(mode==="storage-final-replaced"){const changed=JSON.parse(value);changed.txId='ab'.repeat(32);const replacement=JSON.stringify(changed);nativeSet.call(this,key,replacement);if(nativeGet.call(this,key)!==replacement)throw Error("FAULT_NOT_APPLIED");}
       else{nativeRemove.call(this,key);if(nativeGet.call(this,key)!==null)throw Error("FAULT_NOT_APPLIED");}
       state.faultAt=performance.now();state.faultKind=mode;state.retainedAtAttempt="not-attempted";return value;}
      return value;
     };
     const deny=name=>(...args)=>{state.tripwires.push(name);throw Error("FORBIDDEN_"+name);};
     const nativeFetch=window.fetch.bind(window);window.fetch=(input,init)=>{const u=new URL(typeof input==="string"?input:input.url,location.href);let observedEvent=null;
      if(u.origin==="https://cardano-mainnet.blockfrost.io"&&init?.method==="POST"){state.submitDispatches++;try{nativeSet.call(sessionStorage,"synthetic:submitDispatches",String(state.submitDispatches));}catch{}}
      if(u.origin==="https://cardano-mainnet.blockfrost.io"&&(!init?.method||init.method==="GET")){
       state.providerGets=(state.providerGets||0)+1;const prior=state.providerEvents?.at(-1),pageAt=performance.now();
       if(u.pathname==="/api/v0/blocks/latest"&&prior?.path!=="/api/v0/epochs/latest")oracle.sourceAt=pageAt;
       const event=observedEvent={id:state.providerGets,path:u.pathname,at:Date.now(),pageAt,sourceAt:oracle.sourceAt,document:oracle.document};(state.providerEvents??=[]).push(event);
       init?.signal?.addEventListener("abort",()=>{state.providerAborts=(state.providerAborts||0)+1;event.abortedAt=Date.now();event.abortAt=performance.now();const b=oracle.active;
        if(b&&b.id===event.id){b.abortAt=event.abortAt;b.sameDocument=b.document===oracle.document;kit.taskSnapshot(b,()=>state.oracleSnapshot());}
       },{once:true});
       event.finalRead=kit.finalEvent(oracle,event);
      }
      if(u.origin===location.origin)return nativeFetch(input,init);if(u.origin!=="https://cardano-mainnet.blockfrost.io")return deny("unexpected-fetch")();if(init?.method==="POST"){state.attemptAt=performance.now();state.attemptClock=Date.now();if(["storage-final-loss","storage-final-replaced"].includes(mode))state.retainedAtAttempt=nativeGet.call(localStorage,"easy1staking:delegation-recovery");}if(init?.credentials!=="omit"||init?.redirect!=="error"||init?.cache!=="no-store")return deny("transport-options")();const sent=nativeFetch(input,init);
      if(observedEvent?.finalRead)return sent.then(response=>{const r=observedEvent.finalRead;r.status=response.status;const body=response.body;if(!body){r.error="missing-body";return response;}const original=body.getReader;
       Object.defineProperty(body,"getReader",{configurable:true,value:function(...args){return kit.readerObserver(Reflect.apply(original,body,args),r,()=>{r.complete=r.done&&r.error===null&&typeof r.expectedBody==="string"&&new TextDecoder().decode(new Uint8Array((r.parts??=[]).flat()))===r.expectedBody;kit.taskSnapshot(r,()=>state.oracleSnapshot());});}});return response;},error=>{observedEvent.finalRead.error=String(error);throw error;});
      return mode==="retry-reported-held-body"&&state.submitDispatches>=2?sent.then(r=>new Response(new ReadableStream({pull(){state.heldBodyPulls=(state.heldBodyPulls||0)+1;return new Promise(()=>{});}},{highWaterMark:0}),{status:r.status,statusText:r.statusText,headers:r.headers})):sent;};
     window.XMLHttpRequest=function(){return deny("xhr")();};window.WebSocket=function(){return deny("socket")();};window.EventSource=function(){return deny("events")();};navigator.sendBeacon=deny("beacon");window.gtag=deny("analytics");
     navigator.storage.persist=deny("persist-prompt");
     // Responding tripwire controls are exercised without outward I/O.
     try{navigator.sendBeacon("https://invalid.example");}catch{}state.control=state.tripwires.pop();
     async function read(value,kind){if(kind==="rewards")oracle.rewardReplies.push({value:structuredClone(value),at:performance.now()});if(kind==="network"&&state.holdNetwork){state.holdNetwork=false;state.networkHeldAt=Date.now();await new Promise(r=>state.releaseNetwork=()=>{state.networkReleasedAt=Date.now();r();});}state.walletReads=(state.walletReads||0)+1;if(state.replyAt!==null&&["post-reply-deadline","post-reply-deadline-hidden","post-reply-timely-hidden"].includes(mode)&&state.postReadIndex++<3)await new Promise(r=>setTimeout(r,delay));return value;}
     if(mode==="status-visible-refresh"){const every=window.setInterval.bind(window);window.setInterval=(fn,ms,...rest)=>every(ms===30000&&typeof fn==="function"?(...a)=>{state.intervalTicks=(state.intervalTicks||0)+1;return fn(...a);}:fn,ms,...rest);}
     const api={getNetworkId:()=>state.failReads?Promise.reject(Error("SYNTHETIC_REFRESH_FAILURE")):read(state.network,"network"),getChangeAddress:()=>read(state.address),getRewardAddresses:()=>read(state.rewards??(mode==="stake-selected-summary"?["e1"+chain.otherHash,"e1"+chain.stakeKeyHash]:[]),"rewards"),getUtxos:()=>read(state.utxos??(mode.startsWith("account-hard-nofunds")?[]:[state.utxo])),async signTx(unsigned,partial){state.signCalls++;state.signAt=performance.now();if(partial!==false)throw Error("PARTIAL_FLAG");if(mode==="sign-declined")throw {code:2,info:"SYNTHETIC_PRIVATE_CANARY"};if(["cancel-approval","account-change","network-change","input-change","registration-change","parameters-change","eligibility-change","same-account-focus"].includes(mode))await new Promise(r=>state.release=r);
      if(mode==="long-consent")await new Promise(r=>setTimeout(r,31000));const witness=await window.syntheticSign(unsigned);state.replyAt=performance.now();
      if(["post-reply-deadline-hidden","post-reply-timely-hidden"].includes(mode)){const before=document.visibilityState;Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"hidden"});state.visibilityTransition={before,after:document.visibilityState,at:performance.now()};document.dispatchEvent(new Event("visibilitychange"));}
      if(mode.startsWith("presubmit-"))state.clockDeltaMs+=baseTime+(600-Number(mode.slice(10)))*1000-Date.now();
      if(mode==="dismiss-poll-after-expiry")state.clockDeltaMs+=baseTime+(600-130)*1000-Date.now();
      if(mode==="final-barrier-expiry")state.clockDeltaMs+=baseTime+(600-124)*1000-Date.now();
      return witness;},signData:deny("signData"),submitTx:deny("wallet-submit")};
     // After a flagged reload every wallet method throws and is counted; status checking must never call one.
     let throwingWallet=false;try{throwingWallet=nativeGet.call(sessionStorage,"synthetic:throwingWallet")==="1";}catch{}
     state.throwingWalletCalls=0;const refuse=()=>{state.throwingWalletCalls++;throw Error("FORBIDDEN_WALLET_AFTER_RELOAD");};
     // retry-refresh-hold: once the harness sets holdEnable, the next enable() call waits for releaseEnable (browser test input).
     window.cardano=(["no-wallet","hint-mobile","hint-desktop","hint-narrow-nontouch","hint-wide-touch","hint-approved","hint-preview","picker-delayed"].includes(mode))?{}:throwingWallet?{synthetic:{enable:refuse,isEnabled:refuse,getNetworkId:refuse,getChangeAddress:refuse,getRewardAddresses:refuse,getUtxos:refuse,signTx:refuse,signData:refuse,submitTx:refuse}}:{synthetic:{enable:async()=>{state.enableCalls++;if(mode==="connect-denied")throw {code:-3,info:"SYNTHETIC_PRIVATE_CANARY"};if((mode==="retry-refresh-hold"||mode.startsWith("account-"))&&state.holdEnable){state.holdEnable=false;state.enableHeldAt=Date.now();await new Promise(r=>{state.releaseEnable=()=>{state.enableReleasedAt=Date.now();r();};});}return read(api);}}};
     if(mode==="pending-entry")nativeSet.call(localStorage,"easy1staking:delegation-recovery",JSON.stringify(pendingRecord));
     state.metadataReads=0;state.isEnabledReads=0;
     const hostile=()=>{state.metadataReads++;throw Error("METADATA_READ");};
     if(["picker-keyboard","picker-delayed"].includes(mode)){
      state.extraProvider=()=>{state.extraEnables=(state.extraEnables||0)+1;return Promise.reject(Error("UNSELECTED_PROVIDER"));};
      const other={enable:state.extraProvider};Object.defineProperties(other,{name:{get:hostile},icon:{get:hostile},isEnabled:{get(){state.isEnabledReads++;throw Error("IS_ENABLED_READ");}}});
      state.otherProvider=other;
      if(mode==="picker-keyboard"){window.cardano.eternl=other;window.cardano.strangewallet=other;window.cardano["bad.id"]={enable:state.extraProvider};window.cardano.unsupported={enable:42};Object.defineProperty(window.cardano,"badEnable",{enumerable:true,get(){return {get enable(){throw Error("ENABLE_GETTER");}};}});Object.defineProperty(window.cardano,"broken",{enumerable:true,get(){throw Error("ENTRY_GETTER");}});}
     }
     if(mode==="hint-mobile"){window.cardano.unsupported={enable:42};Object.defineProperty(window.cardano,"broken",{enumerable:true,get(){throw Error("UNUSABLE_PROVIDER");}});}
     state.providerGets??=0;state.providerAborts??=0;state.providerEvents??=[];state.controls=[];
     for(const probe of [()=>window.fetch('https://invalid.example'),()=>new XMLHttpRequest(),()=>new WebSocket('wss://invalid.example'),()=>new EventSource('https://invalid.example'),()=>navigator.sendBeacon('https://invalid.example'),()=>api.signData(),()=>api.submitTx(),()=>navigator.storage.persist(),()=>window.gtag()]){try{probe();}catch{}state.controls.push(state.tripwires.pop());}
     // 360 px layout sampler (browser test input only). A MutationObserver on the document records the status-line text and the rendered phase on every batch.
     // The three overflow probes run only on batches where styles are applied: parsing is done and every stylesheet link has its sheet. Earlier parse-time
     // batches are counted (styled:false), never probed, because the browser never paints that unstyled state. Once styles apply, one probe also runs on the
     // next animation frame, so the first styled state is measured even when no further mutation follows.
     // Page: scrollWidth beyond clientWidth. Elements and text nodes (Range rects) inside #delegate: right edge beyond clientWidth + 0.5, outside overflow-x auto/scroll containers.
     const scrolled=n=>{for(let e=n.parentElement;e&&e!==document.documentElement;e=e.parentElement){const o=getComputedStyle(e).overflowX;if(o==="auto"||o==="scroll")return true;}return false;};
     const label=e=>e?e.tagName.toLowerCase()+(e.id?"#"+e.id:"")+(typeof e.className==="string"&&e.className.trim()?"."+e.className.trim().split(/\s+/).join("."):""):null;
     const probe=()=>{const root=document.documentElement,limit=root.clientWidth+0.5,delegate=document.getElementById("delegate"),out={page:root.scrollWidth>root.clientWidth,elements:[],texts:[]};
      if(delegate){for(const e of delegate.querySelectorAll("*")){const r=e.getBoundingClientRect();if(r.right>limit&&!scrolled(e))out.elements.push({node:label(e),right:r.right});}
       const walk=document.createTreeWalker(delegate,NodeFilter.SHOW_TEXT);for(let n=walk.nextNode();n;n=walk.nextNode()){if(!n.textContent.trim())continue;const range=document.createRange();range.selectNodeContents(n);if([...range.getClientRects()].some(r=>r.right>limit)&&!scrolled(n))out.texts.push({parent:label(n.parentElement),text:n.textContent.slice(0,80)});}}
      return out;};
     const styled=()=>document.readyState!=="loading"&&[...document.querySelectorAll('link[rel="stylesheet"]')].every(l=>l.sheet!==null);
     // The rendered phase is read from the panel's committed React state (a pure read; the controller is never called). The node's own fiber
     // pointer may be the stale alternate (one render behind), so the fiber whose props are the node's current props is used; stale=true keeps
     // the old reading, recorded only as evidence of the lag this fixes.
     const renderedPhase=(stale=false)=>{try{const d=document.getElementById("delegate"),keys=d?Object.keys(d):[],key=keys.find(k=>k.startsWith("__reactFiber$")),props=keys.find(k=>k.startsWith("__reactProps$"));let f=key?d[key]:null;if(!stale&&f&&f.alternate&&props&&f.memoizedProps!==d[props]&&f.alternate.memoizedProps===d[props])f=f.alternate;for(;f;f=f.return)for(let h=f.memoizedState;h&&typeof h==="object"&&"next" in h;h=h.next){const v=h.memoizedState;if(v&&typeof v==="object"&&typeof v.phase==="string"&&"recovery" in v)return v.phase;}}catch{}return null;};
     state.probe=probe;state.styled=styled;state.renderedPhase=renderedPhase;state.layoutBatches=0;state.preStyleBatches=0;state.probedSamples=0;let lastSample="",framed=false;
     const send=s=>{if(typeof window.syntheticLayout==="function")window.syntheticLayout(s).catch(()=>{});};
     const sample=frame=>{try{const status=document.querySelector('#delegate [role="status"]')?.textContent??null,phase=renderedPhase(),stalePhase=renderedPhase(true),cancelShown=[...document.querySelectorAll('#delegate button')].some(b=>b.textContent==="Cancel here"),reviewShown=!!document.querySelector('#delegate [aria-label="Delegation review"]');
      if(!styled()){state.preStyleBatches++;send({path:location.pathname,status,phase,stalePhase,cancelShown,reviewShown,styled:false,fired:false,at:Date.now()});return;}
      state.probedSamples++;let p;try{p=probe();}catch(error){p={page:false,elements:[],texts:[],error:String(error)};}
      const s={path:location.pathname,status,phase,stalePhase,cancelShown,reviewShown,styled:true,frame,page:p.page,elements:p.elements,texts:p.texts,error:p.error??null};
      s.fired=!!(s.error||s.page||s.elements.length||s.texts.length);const key=JSON.stringify([s.path,s.status,s.phase,s.fired]);if(key===lastSample&&!s.fired&&!frame)return;lastSample=key;s.at=Date.now();send(s);
      if(!framed){framed=true;requestAnimationFrame(()=>sample(true));}}catch{}};
     // Styles can apply with no further mutation: a frame watch probes the first styled state once.
     const watch=()=>{if(framed)return;try{if(styled()){framed=true;sample(true);return;}}catch{}requestAnimationFrame(watch);};requestAnimationFrame(watch);
     new MutationObserver(()=>{state.layoutBatches++;sample(false);}).observe(document,{subtree:true,childList:true,characterData:true,attributes:true});
    };
    await context.addInitScript({content:"window.syntheticOracleFactory=("+sourceOracleKit.toString()+");("+installPageInputs.toString()+")("+JSON.stringify({baseTime,chain,mode:name,delay:fixture.postReplyReadDelayMs,pendingRecord:fixture.otherTabRecord})+");"});
    await context.route("**/*",async route=>{
     const request=route.request(),u=new URL(request.url());if(u.origin===pageOrigin&&request.method()==="GET"){
      if(pageOrigin===origin)return route.continue();const local=await observedFetch(origin+u.pathname+u.search);return route.fulfill({status:local.status,headers:Object.fromEntries([...local.headers].filter(([k])=>!["content-encoding","content-length","transfer-encoding"].includes(k))),body:Buffer.from(await local.arrayBuffer())});
     }
     if(u.origin!=="https://cardano-mainnet.blockfrost.io"||!u.pathname.startsWith("/api/v0/")){report.unexpected.push({url:request.url(),method:request.method()});return route.abort();}
     const p=u.pathname.slice(7),entry={url:request.url(),method:request.method(),path:p,at:Date.now()};record.http.push(entry);
     if(request.method()==="POST"){
      assert.equal(p,"/tx/submit");const bytes=request.postDataBuffer(),expected=record.signatures[record.signatures.length-1];assert(expected,"SIGN_BEFORE_POST");assert.equal(bytes.toString("hex"),expected.signedHex,"EXACT_GUARDED_POST_BYTES");assert.equal(request.headers()["content-type"],"application/cbor");record.posts.push({txId:expected.txId,hex:bytes.toString("hex"),at:Date.now()});
      if(name==="submit-timeout"||name==="confirm-unknown-outcome")await new Promise(r=>setTimeout(r,61000));
      // The tab "resumes" after the POST is dispatched and before status starts: the existing synthetic page clock moves past dispatch + 180 s.
      if(name==="confirm-resumed-after-deadline"||plan.visibleRefresh)await routeStep(async()=>{record.walletAtPost=await page.evaluate(()=>({enableCalls:window.synthetic.enableCalls,signCalls:window.synthetic.signCalls,walletReads:window.synthetic.walletReads||0,throwing:window.synthetic.throwingWalletCalls}));});
      // Dismissal cases resume the same way (except the poll case), so status work shows the apology with no reads; the poll case moves to TTL + 2 s instead.
      if(name==="dismiss-poll-after-expiry")await routeStep(async()=>{record.clockJump=await page.evaluate(target=>{const before=Date.now();window.synthetic.clockDeltaMs+=target-Date.now();return{target,before,after:Date.now()};},baseTime+600*1000+2000);});
      if(name==="confirm-resumed-after-deadline"||name.startsWith("dismiss-")&&name!=="dismiss-poll-after-expiry")await routeStep(async()=>{record.clockJump=await page.evaluate(()=>{const before=Date.now();window.synthetic.clockDeltaMs+=181000;return{ms:181000,before,after:Date.now()};});});
      if(name==="cancel-transmission"){await routeStep(()=>page.getByRole("button",{name:"Cancel here"}).click());await new Promise(r=>setTimeout(r,100));}
      if(name==="storage-after-transmission"){await routeStep(async()=>{const other=await context.newPage();await other.goto(origin+"/pool");await other.evaluate(()=>{localStorage.removeItem("easy1staking:delegation-recovery");});await other.close();});await page.waitForTimeout(100);}
      // Retry cases: the first POST resumes past the poll budget (+181 s) and answers 500; a later POST is a deliberate retry of the same bytes.
      if(name.startsWith("retry-")){
       const n=record.posts.length,bad=()=>route.fulfill({status:500,contentType:"application/json",body:'{"error":"SYNTHETIC_PRIVATE_CANARY"}'}),jump=()=>routeStep(async()=>{record.clockJumps=(record.clockJumps||[]).concat([await page.evaluate(()=>{const before=Date.now();window.synthetic.clockDeltaMs+=181000;return{ms:181000,before,after:Date.now()};})]);});
       // React commits the emits of one task together, so a transient status line may never reach the DOM sampler: a test listener on the
       // controller (a pure getView read) records every emitted phase and message from the first POST on.
       if(n===1){st.samplesAtFirstPost=record.layout.samples.length;await routeStep(()=>page.evaluate(()=>{let fiber=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))[1];for(;fiber;fiber=fiber.return){let state=fiber.memoizedState;while(state){const c=state.memoizedState?.current;if(c?.getView&&c?.approve){window.syntheticViews=[];c.subscribe(()=>{try{const v=c.getView();window.syntheticViews.push({phase:v.phase,message:v.message});}catch{}});return;}state=state.next;}}throw Error('CONTROLLER_REF_NOT_FOUND');}));await jump();return name==="retry-after-report"?route.fulfill({status:400,contentType:"application/json",body:fixture.reportReplies.ledger,headers:{"access-control-allow-origin":"*"}}):bad();}
       const at=Date.now(),attemptClock=await page.evaluate(()=>window.synthetic.attemptClock).catch(()=>null);record.retryPosts=(record.retryPosts||[]).concat([{n,at,attemptClock}]);
       if(name==="retry-same-bytes")await routeStep(async()=>{record.lockAtPost=await page.evaluate(()=>navigator.locks.query());});
       // A held POST whose page gave up records its late fulfilment instead of throwing.
       if(name==="retry-post-timeout"||name==="retry-post-unknown-disconnect"){st.postHeldAt=Date.now();await new Promise(r=>setTimeout(r,name==="retry-post-timeout"?61000:3000));st.postHeldUntil=Date.now();try{await bad();}catch(error){st.lateFulfil=(st.lateFulfil||[]).concat([String(error?.message??error).split("\n")[0]]);}return;}
       await jump();
       if(name==="retry-again-after-unknown"&&n===2)return bad();
       if(name==="retry-reported-held-body"&&n===2)return route.fulfill({status:400,contentType:"application/json",body:fixture.reportReplies.ledger,headers:{"access-control-allow-origin":"*"}});
       return route.fulfill({status:200,contentType:"application/json",body:JSON.stringify(expected.txId),headers:{"access-control-allow-origin":"*"}});
      }
      // W8 reported validation error: a first-attempt 400 in the narrow local form (reported-*, the new dismiss-* cases) or a near miss that stays unknown (submit-400-*).
      if(name==="reported-ledger")await routeStep(async()=>{record.clockJump=await page.evaluate(()=>{const before=Date.now();window.synthetic.clockDeltaMs+=181000;return{ms:181000,before,after:Date.now()};});});
      if(name==="reported-then-confirmed")await routeStep(()=>page.evaluate(()=>{let fiber=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))[1];for(;fiber;fiber=fiber.return){let state=fiber.memoizedState;while(state){const c=state.memoizedState?.current;if(c?.getView&&c?.approve){window.syntheticViews=[];c.subscribe(()=>{try{const v=c.getView();window.syntheticViews.push({phase:v.phase,message:v.message});}catch{}});return;}state=state.next;}}throw Error('CONTROLLER_REF_NOT_FOUND');}));
      if(["reported-ledger","reported-then-confirmed","reported-poll-budget","dismiss-after-report","dismiss-reported-seen-then-404","dismiss-reported-spent-by-id"].includes(name))return route.fulfill({status:400,contentType:"application/json",body:fixture.reportReplies.ledger,headers:{"access-control-allow-origin":"*"}});
      if(name==="submit-400-bad-inputs")return route.fulfill({status:400,contentType:"application/json",body:fixture.reportReplies.badInputs,headers:{"access-control-allow-origin":"*"}});
      if(name==="submit-400-not-ledger")return route.fulfill({status:400,contentType:"application/json",body:fixture.reportReplies.notLedger,headers:{"access-control-allow-origin":"*"}});
      if(name==="submit-400-oversized")return route.fulfill({status:400,contentType:"application/json",body:OVERSIZED,headers:{"access-control-allow-origin":"*"}});
      // dismiss-keep-hides-retry: after the dismiss- clock move above, the first POST answers 500, so the outcome is unknown and the page keeps the signed bytes.
      if(name==="dismiss-keep-hides-retry")return route.fulfill({status:500,contentType:"application/json",body:'{"error":"SYNTHETIC_PRIVATE_CANARY"}'});
      if(name==="submit-bad-status")return route.fulfill({status:500,contentType:"application/json",body:'{"error":"SYNTHETIC_PRIVATE_CANARY"}'});
      if(name==="submit-missing-body")return route.fulfill({status:200,contentType:"application/json",body:""});
      if(name==="submit-malformed")return route.fulfill({status:200,contentType:"application/json",body:'{"raw":"SYNTHETIC_PRIVATE_CANARY"}'});
      if(name==="submit-mismatch")return route.fulfill({status:200,contentType:"application/json",body:JSON.stringify("ab".repeat(32))});
      if(name==="submit-interrupted-body")return route.abort("failed");
      return route.fulfill({status:200,contentType:"application/json",body:JSON.stringify(expected.txId),headers:{"access-control-allow-origin":"*"}});
     }
     assert.equal(request.method(),"GET");let value;
     if(accountCase&&st.accountHold&&p==="/pools/"+chain.poolHash+"/metadata"){
      const hold=st.accountHold;st.accountHold=null;hold.heldAt=Date.now();hold.url=request.url();hold.hostClock="Date.now";record.accountHolds??=[];record.accountHolds.push(hold);
      hold.binding=await page.evaluate(path=>{const s=window.synthetic,event=s.providerEvents?.at(-1);if(event?.path!=="/api/v0"+path)throw Error("INSTRUMENT_HELD_REQUEST_IDENTITY");return{...event,pageNow:performance.now()};},p);
      hold.sourceEntry=record.accountEntries.events.filter(x=>x.label==="source").at(-1);hold.stageEntry=record.accountEntries.events.filter(x=>x.label==="stage"&&x.token===hold.sourceEntry?.token).at(-1);
      assert(hold.stageEntry&&hold.sourceEntry,"INSTRUMENT_HELD_OWNING_STAGE");
      await new Promise(resolve=>{const timer=setTimeout(()=>{hold.instrumentTimeout=true;resolve();},20000);hold.release=()=>{clearTimeout(timer);hold.releasedAt=Date.now();resolve();};});
      const rawRoute=route;route={fulfill:options=>rawRoute.fulfill(options).catch(error=>{hold.late=failureText(error);}),abort:reason=>rawRoute.abort(reason).catch(error=>{hold.late=failureText(error);})};
     }
     if(accountCase&&st.accountFailure==="INPUT"&&p.startsWith("/addresses/")&&p.endsWith("/utxos"))return route.fulfill({status:200,contentType:"application/json",body:"[]"});
     if(accountCase&&st.accountFailure&&(p==="/accounts/"+account||p==="/accounts/"+alternate.account)){
      const code=st.accountFailure,status={TRANSPORT:500,AUTHORIZATION:401,QUOTA:429,NOT_FOUND:404}[code];
      if(status)return route.fulfill({status,contentType:"application/json",body:"{}"});
      if(code==="TIMEOUT"){await new Promise(r=>setTimeout(r,11000));return route.fulfill({status:200,contentType:"application/json",body:"{}"}).catch(error=>{(record.providerLate??=[]).push(failureText(error));});}
      if(code==="COHERENCE")return route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({...s.routes.get(p),registered:false})});
      if(code==="JSON")return route.fulfill({status:200,contentType:"application/json",body:"{"});
      if(code==="RESPONSE")return route.fulfill({status:200,contentType:"application/json",body:'{"stake_address":1}'});
      if(code==="LIMIT")return route.fulfill({status:200,contentType:"application/json",headers:{"content-length":"4194305"},body:"{}"});
     }

     if((["provider-404","provider-error","stake-unavailable"].includes(name))&&p==="/accounts/"+account)return route.fulfill({status:name==="provider-404"?404:500,contentType:"application/json",body:'{"raw":"SYNTHETIC_PRIVATE_CANARY"}'});
     if(["cancel-postreply","disconnect-postreply","dispose-postreply"].includes(name)&&p==="/pools/"+chain.poolHash+"/metadata"&&await page.evaluate(()=>window.synthetic.replyAt!==null)){
      record.afterReplyVeto=true;
      if(name==="dispose-postreply")await routeStep(()=>page.goto(origin+'/'));else await routeStep(()=>page.getByRole('button',{name:name==="cancel-postreply"?'Cancel here':'Disconnect wallet'}).click());
     }
     if(["post-reply-deadline","post-reply-deadline-hidden"].includes(name)&&p==="/pools/"+chain.poolHash+"/metadata"&&await page.evaluate(()=>window.synthetic.replyAt!==null))await new Promise(r=>setTimeout(r,8000));
     // Retry reads after a click are labelled in order (blocks#n, epochs#n, lookup#n); a case may hold one label or pin the tip it serves.
     if(name.startsWith("retry-")&&st.rw&&st.rw.active){
      const w=st.rw,label=p==="/blocks/latest"?"blocks#"+(++w.blocks):p==="/epochs/latest"?"epochs#"+(++w.epochs):p==="/txs/"+golden.txId?"lookup#"+(++w.lookups):null;entry.retryLabel=label;
      if(label&&w.holds[label]){
       const hold={label,at:Date.now()};w.held.push(hold);await new Promise(r=>setTimeout(r,w.holds[label]));hold.until=Date.now();
       // A held read can outlive its request (abort, dispose, navigation): its late fulfilment is recorded, never thrown from the route handler.
       const raw=route,late=error=>{st.lateFulfil=(st.lateFulfil||[]).concat([String(error?.message??error).split("\n")[0]]);};route={fulfill:o=>raw.fulfill(o).catch(late),abort:e=>raw.abort(e).catch(late)};
      }
      if(label&&label===w.pinLabel){await routeStep(()=>page.evaluate(t=>{window.synthetic.clockDeltaMs+=t-Date.now();},w.pinClock));st.pinned=w.pinTip;w.pinnedAt=Date.now();}
     }
     if(statusPath(p)){
      if(p==="/txs/"+golden.txId&&!st.inclusion&&st.lookups+1===(plan.notFound??-1)+1){
       if(plan.disconnectOnFound)await routeStep(()=>page.getByRole("button",{name:"Disconnect wallet"}).click());
       if(plan.disposeOnFound){
        // The found lookup is answered only after a successful detach proof: the home click, the URL, the panel's detachment, then 1 s. A failed or
        // timed-out proof records "detach-failed" with the panel count and aborts the lookup unanswered; a lookup that arrives while no proof has
        // succeeded is aborted too (withheld). The case asserts the outcome (FOUND_ANSWERED_AFTER_DETACH) before its waits and product labels.
        // A late answer after a successful proof cannot reach a page and is recorded, never thrown.
        const first=!st.foundDispose,fd=st.foundDispose??={outcome:null,heldAt:Date.now(),detachedAt:null,answeredAt:null,error:null,panelAtFailure:null,withheld:0,abortErrors:[]};
        if(first){let proved=false;try{await page.locator('a[aria-label="easy1staking home"]').first().click({timeout:10000});await page.waitForURL(origin+"/",{timeout:20000});await page.locator("#delegate").waitFor({state:"detached",timeout:15000});fd.detachedAt=Date.now();await page.waitForTimeout(1000);proved=true;}catch(error){fd.error=String(error?.message??error).split("\n")[0];}
         st.navigatedAt=Date.now();if(proved)fd.answeredAt=Date.now();else fd.panelAtFailure=await page.locator("#delegate").count().catch(()=>null);fd.outcome=proved?"detached":"detach-failed";}
        if(fd.outcome!=="detached"){fd.withheld++;try{await route.abort();}catch(error){fd.abortErrors.push(String(error?.message??error).split("\n")[0]);}return;}
        const raw=route,late=error=>{st.lateFulfil=(st.lateFulfil||[]).concat([String(error?.message??error).split("\n")[0]]);};route={fulfill:o=>raw.fulfill(o).catch(late),abort:e=>raw.abort(e).catch(late)};}
      }
      // A visible wallet refresh while the first check's transaction lookup is in flight.
      if(plan.visibleRefresh&&p==="/txs/"+golden.txId&&st.lookups===0&&!st.refresh)await routeStep(async()=>{const counts=()=>page.evaluate(()=>({enableCalls:window.synthetic.enableCalls,walletReads:window.synthetic.walletReads||0,visibility:document.visibilityState}));
       const before=await counts();await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await page.waitForFunction(n=>window.synthetic.enableCalls>n,before.enableCalls,{timeout:5000,polling:50});await page.waitForTimeout(500);st.refresh={before,after:await counts(),at:Date.now()};});
      value=statusValue(p);entry.status=value===NOT_FOUND?404:200;
      if(value===NOT_FOUND)return route.fulfill({status:404,contentType:"application/json",body:'{"status_code":404,"error":"Not Found","message":"The requested component has not been found."}',headers:{"access-control-allow-origin":"*"}});
     }else if(unseen.has(p)){entry.status=404;return route.fulfill({status:404,contentType:"application/json",body:'{"status_code":404,"error":"Not Found","message":"The requested component has not been found."}',headers:{"access-control-allow-origin":"*"}});
     }else if(name==="dismiss-cross-id"&&p===`/txs/${fixture.otherTabRecord.inputRefs[0].split("#")[0]}/utxos`){
      // dismiss-cross-id only: B's own eligibility rows (its one input, unspent), answered by the generic 200 fulfilment below.
      value=clone(s.routes.get(`/txs/${chain.fundingId}/utxos`));value.hash=fixture.otherTabRecord.inputRefs[0].split("#")[0];value.outputs=value.outputs.filter(o=>o.output_index===0).map(o=>({...o,consumed_by_tx:null}));st.rowsServed.push({consumed:null,ownKey:true,held:false,crossId:true});
     }else if(name.startsWith("dismiss-")&&name!=="dismiss-missing-rows"&&p===`/txs/${chain.fundingId}/utxos`&&record.posts.length){
      // W7 eligibility rows after the POST: every funding output carries an own consumed_by_tx key (the case's spender, null by default); a held read waits 3 s first.
      const held=st.holdRows;if(held){st.holdRows=false;st.heldAt=Date.now();
       // dismiss-dispose: only the case's explicit st.releaseRows(), called after the panel has detached, lets this read be answered. Its 20 s watchdog
       // never answers: it records "timed-out" (an instrument failure the case asserts red) and aborts the read. Every other holder keeps the fixed 3 s hold.
       if(name==="dismiss-dispose")st.heldOutcome=await new Promise(r=>{const t=setTimeout(()=>{st.releaseRows=()=>{st.releaseAfterTimeout=Date.now();};r("timed-out");},20000);st.releaseRows=()=>{clearTimeout(t);st.releasedAt=Date.now();st.releaseRows=()=>{};r("released");};});
       else await new Promise(r=>setTimeout(r,3000));
       st.heldUntil=Date.now();
       if(st.heldOutcome==="timed-out"){try{await route.abort();}catch(error){st.heldFulfilment=String(error?.message??error).split("\n")[0];}return;}}
      value=clone(s.routes.get(p));value.outputs=value.outputs.map(o=>({...o,consumed_by_tx:st.consumed}));entry.consumed=st.consumed;
      st.rowsServed.push({consumed:st.consumed,ownKey:value.outputs.every(o=>Object.prototype.hasOwnProperty.call(o,"consumed_by_tx")),held});
      // A held read can outlive its page (Keep, dispose, navigation): its late fulfilment is recorded, never thrown from the route handler.
      if(held)try{return await route.fulfill({status:200,contentType:"application/json",body:JSON.stringify(value),headers:{"access-control-allow-origin":"*"}});}catch(error){st.heldFulfilment=String(error?.message??error).split("\n")[0];return;}
     }else if(p==="/blocks/latest"){
      // A navigation or reload can destroy the page context mid-read; that read then fails as transport, never as a handler crash.
      const observed=await page.evaluate(()=>({now:Date.now(),afterReply:window.synthetic.replyAt!==null,jump:window.synthetic.clockDeltaMs})).catch(()=>null);if(!observed)return route.abort();
      const slot=observed.afterReply||observed.jump>0?baseSlot+BigInt(Math.floor((observed.now-baseTime)/1000)):baseSlot;
      const at=n=>({slot:Number(n),epoch:664,hash:n===baseSlot?chain.tipHash:id(Number(n)),height:Number(n-100000000n),time:(baseTime+Number(n-baseSlot)*1000)/1000});
      // Split tips: the first read after the POST pins T2 at the live tip and answers T1 two slots below it, so T1 and T2 differ.
      if((plan.tipHashReuse||plan.t1HashReuse||plan.laterTipFork)&&record.posts.length&&!st.pinned){st.pinned=at(slot);value=at(slot-2n);}
      // Rollback during final confirmation: the recheck's first tip read answers the live tip and its second 3 slots lower.
      else if(st.rollback&&st.rollback.reads<2){if(!st.rollback.live)st.rollback.live=at(slot);value=st.rollback.reads++===0?st.rollback.live:at(BigInt(st.rollback.live.slot)-3n);}
      else value=st.pinned??at(slot);entry.slot=value.slot;st.lastTip=value;
     }else value=s.routes.has(p)?s.routes.get(p):p.startsWith("/txs/")?s.txs[p.slice(5)]:undefined;
     if(accountCase&&st.accountFailure==="STALE"&&p==="/blocks/latest")value={...value,slot:value.slot-31,time:value.time-31,height:value.height-31,hash:id(value.slot-31)};
     assert.notEqual(value,undefined,"EXPLICIT_SOURCE_FIXTURE "+p);if(Array.isArray(value)&&u.searchParams.has("page")){const n=Number(u.searchParams.get("page"));value=value.slice((n-1)*100,n*100);}
     if(accountCase&&st.finalReadArmed&&p==="/blocks/latest"){
      st.finalReadIdentity=await oracleKit.captureFinalIdentity(st,st.finalReadBinding,()=>page.evaluate(body=>{const event=window.synthetic.providerEvents.at(-1),r=event?.finalRead;if(event?.path!=="/api/v0/blocks/latest"||!r?.armed)throw Error("INSTRUMENT_FINAL_READ_RUNTIME_ARM_MISSING");r.expectedBody=body;return{id:event.id,path:event.path,sourceAt:event.sourceAt,document:event.document};},JSON.stringify(value)),()=>route.abort());record.finalReadDiagnostic=st.finalReadDiagnostic;record.finalReadIdentity=st.finalReadIdentity;st.finalReadArmed=false;if(st.finalReadIdentity===null)return;
     }
     return route.fulfill({status:200,contentType:"application/json",body:JSON.stringify(value),headers:{"access-control-allow-origin":"*"}});
    });
    page=await context.newPage();page.on("pageerror",e=>record.errors.push(String(e)));
    if(name==="review-navigation")poolObserver=observePoolRequests(page,pageOrigin,record);
    const statusLine=()=>page.evaluate(()=>document.querySelector('#delegate [role="status"]')?.textContent||"");
    const currentView=()=>page.evaluate(()=>{let fiber=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))[1];for(;fiber;fiber=fiber.return){let state=fiber.memoizedState;while(state){const c=state.memoizedState?.current;if(c?.getView&&c?.approve)return JSON.parse(JSON.stringify(c.getView()));state=state.next;}}throw Error('CONTROLLER_REF_NOT_FOUND');});
    // Exact stop copy and machine reason for the listed pre-send stops, after a fixed settle; the text is asserted before the reason.
    const stopCopy=async()=>{const expect=fixture.stopCopies[name];if(!expect)return;await page.waitForTimeout(500);const text=await statusLine(),v=await currentView(),storedRecord=await page.evaluate(()=>localStorage.getItem("easy1staking:delegation-recovery")).catch(()=>"UNREADABLE");record.stop={text,phase:v.phase,failureReason:v.failureReason,storedRecord};assert.equal(text,expect.text,"STOP_COPY");assert.equal(v.failureReason,expect.reason,"STOP_REASON");await noInvitation(page,"REFUSED",record);};
    // Each served-chunk read is handled when created and settled in this case's finally: a mismatch or failed read while active disqualifies the case; one cut off by teardown is counted.
    onResponse=response=>{const u=new URL(response.url());if(u.pathname.startsWith("/_next/static/")&&u.pathname.endsWith(".js")){const read=response.body().then(bytes=>{try{const c=chunkCheck(u.pathname,bytes,path.join(app,".next","static"));if(c.actual!==undefined)report.chunks.push({path:u.pathname,sha256:c.actual,bytes:bytes.length});if(c.failure)record.chunkIdentityFailures.push(c.failure);}catch(error){record.chunkIdentityFailures.push({kind:"identity-error",path:u.pathname,failure:failureText(error)});}},error=>{if(closing)record.chunkReadsAbandonedAtClose++;else{record.chunkReadErrors.push(failureText(error));record.chunkIdentityFailures.push({kind:"read-error",path:u.pathname,failure:failureText(error)});}});read.catch(()=>{});caseReads.push(read);pending.push(read);}};page.on("response",onResponse);
    await page.goto(pageOrigin+"/pool?uri=https%3A%2F%2Finvalid.example");await page.locator('#delegate [role="status"]').waitFor();await page.waitForFunction(()=>document.querySelector('#delegate [role="status"]')?.textContent!=="Preparing wallet controls…");
    if(["unified-entry","picker-keyboard","picker-delayed","hint-mobile","hint-desktop","hint-narrow-nontouch","hint-wide-touch","hint-provider","hint-approved","hint-preview","review-navigation","pending-entry","picker-pending-storage","picker-pending-select","review-content"].includes(name)){
     const noEffects=async()=>{const e=await page.evaluate(()=>({sign:window.synthetic.signCalls,dispatch:window.synthetic.submitDispatches}));assert.deepEqual(e,{sign:0,dispatch:0},"BROWSE_ZERO_TRANSACTION_EFFECTS");assert.equal(record.posts.length,0,"BROWSE_ZERO_POST");assert(await page.locator("#delegate .btn-primary:visible").count()<=1,"ONE_PRIMARY_ACTION");};
     const opener=page.getByRole("button",{name:"Connect wallet",exact:true}),modal=page.getByRole("dialog",{name:"Choose a wallet",exact:true});
     if(name==="pending-entry"){
      assert.equal(await opener.count(),0,"RECOVERY_ENTRY_EXCLUSIVITY");assert.equal(await page.getByRole("button",{name:"Delegate to EASY1",exact:true}).count(),0,"RECOVERY_NO_DELEGATE");
      const v=await currentView();assert.equal(v.txId,fixture.otherTabRecord.txId,"RECOVERY_ACTIVE_ID");assert.equal(v.recovery.status,"pending","RECOVERY_STATE");assert(await page.getByRole("button",{name:"Check status",exact:true}).isVisible(),"RECOVERY_STATUS_ACCESSIBLE");
      await saveIdentity(page);await page.locator('header .nav-pool a.stake-nav').click();const retained=await page.evaluate(()=>window.syntheticIdentityRead());record.pendingIdentity=retained;assert(retained.document&&retained.controller,"PENDING_CONTROLLER_RETAINED");assert.equal((await currentView()).txId,fixture.otherTabRecord.txId,"PENDING_NAV_ACTIVE_ID");
     }else{
      assert.equal(await opener.count(),1,"UNIFIED_CONNECT_PRIMARY_PRESENT");
      if(name==="unified-entry"){
       const initial=await observedFetch(origin+"/pool").then(r=>r.text());assert.equal((initial.match(/<h1(?:\s|>)/g)||[]).length,1,"ONE_SSR_H1");
       assert.equal(await page.locator('#delegate h1').count(),1,"UNIFIED_HEADING");assert.equal(await page.locator('#delegate .pool-data').count(),1,"UNIFIED_FACTS");assert.equal(await page.locator('#delegate [data-wallet-card]').count(),1,"UNIFIED_CARD");
       assert.equal(await page.locator('header .nav-pool a.stake-nav').getAttribute('href'),'/pool#delegate',"HEADER_ENTRY_TARGET");await page.screenshot({path:path.join(output,"disconnected-360.png"),fullPage:true});
       const order=await page.evaluate(()=>{const r=document.getElementById('delegate'),a=r.querySelector('[data-wallet-card]'),f=r.querySelector('.pool-data');return {action:a.getBoundingClientRect().top,facts:f.getBoundingClientRect().top,story:!!(r.compareDocumentPosition(document.getElementById('pool-identity-title'))&Node.DOCUMENT_POSITION_FOLLOWING)};});assert(order.action<order.facts&&order.story,"MOBILE_ACTION_BEFORE_FACTS_STORY");
       await page.setViewportSize({width:1440,height:1000});const grid=await page.locator('#delegate').evaluate(r=>{const a=r.querySelector('[data-wallet-card]').getBoundingClientRect(),f=r.querySelector('.pool-data').getBoundingClientRect();return a.left>f.left&&a.width>250&&f.width>250;});assert(grid,"DESKTOP_TWO_COLUMNS");await page.screenshot({path:path.join(output,"disconnected-1440.png"),fullPage:true});
       await page.goto(origin+'/');assert.equal(await page.locator('a.pool-action').getAttribute('href'),'/pool#delegate',"HOME_ENTRY_TARGET");await page.locator('a.pool-action').click();await opener.waitFor();assert.equal(new URL(page.url()).hash,'#delegate',"INITIAL_FRAGMENT_ARRIVAL");assert.equal(await page.locator('#delegate').evaluate(e=>e.getBoundingClientRect().top<innerHeight),true,"INITIAL_FRAGMENT_VISIBLE");
      }else if(name.startsWith("hint-")){
       const hint=page.locator('[data-wallet-hint]');assert.equal(await hint.count(),0,"HINT_NOT_IMMEDIATE");await page.waitForTimeout(4500);
       const positive=!["hint-desktop","hint-provider","hint-narrow-nontouch","hint-wide-touch"].includes(name);assert.equal(await hint.count(),positive?1:0,"HINT_CONDITIONAL_VISIBILITY");
       if(positive){const href=await hint.locator('a').count()?await hint.locator('a').getAttribute('href'):null;assert.equal(href,pageOrigin===origin?null:'web+cardano://browse/v1?uri='+encodeURIComponent(pageOrigin+'/pool'),"HINT_APPROVED_ORIGIN_ONLY");await page.evaluate(()=>{window.cardano.late={enable:()=>{throw Error('NO_AUTO_ENABLE');}};});await page.waitForTimeout(2200);assert.equal(await hint.count(),0,"LATE_PROVIDER_HIDES_HINT");}
      }else if(name.startsWith("picker-")){
       await opener.click();await modal.waitFor();assert.equal(await modal.evaluate(e=>e.open&&e.matches(':modal')),true,"NATIVE_MODAL_OPEN");assert.equal(await page.evaluate(()=>window.synthetic.enableCalls),0,"PICKER_LISTING_ZERO_ENABLE");
       if(name==="picker-keyboard"){
        assert.equal(await page.evaluate(()=>window.synthetic.metadataReads),0,"PICKER_UNREAD_METADATA");
        const names=await modal.locator('[data-wallet-id]').evaluateAll(es=>es.map(e=>e.getAttribute('data-wallet-id')).sort());assert.deepEqual(names,['eternl','strangewallet','synthetic'],"PICKER_ALL_USABLE_PROVIDERS");assert.equal(await modal.locator('img').count(),0,"PICKER_NO_REMOTE_ICONS");await page.screenshot({path:path.join(output,"picker-360.png"),fullPage:true});await page.setViewportSize({width:1440,height:1000});await page.screenshot({path:path.join(output,"picker-1440.png"),fullPage:true});await page.setViewportSize({width:360,height:800});
        await modal.getByRole('button',{name:'Cancel',exact:true}).focus();await page.keyboard.press('Tab');assert.equal(await modal.evaluate(d=>d.contains(document.activeElement)),true,"PICKER_TAB_CONTAINED");await page.keyboard.press('Shift+Tab');assert.equal(await modal.evaluate(d=>d.contains(document.activeElement)),true,"PICKER_SHIFT_TAB_CONTAINED");
        await page.keyboard.press('Escape');assert.equal(await modal.count(),0,"PICKER_ESCAPE_CLOSE");assert.equal(await opener.evaluate(e=>document.activeElement===e),true,"PICKER_ESCAPE_RETURN_FOCUS");await opener.click();await page.getByRole('dialog').getByRole('button',{name:'Cancel',exact:true}).click();assert.equal(await modal.count(),0,"PICKER_CANCEL_CLOSE");assert.equal(await opener.evaluate(e=>document.activeElement===e),true,"PICKER_CANCEL_RETURN_FOCUS");
        await pickWallet(page,true);await page.getByRole('button',{name:'Delegate to EASY1',exact:true}).waitFor();assert.equal(await page.evaluate(()=>window.synthetic.enableCalls),1,"PICKER_SELECT_ONCE");assert.equal(await page.evaluate(()=>window.synthetic.extraEnables||0),0,"UNSELECTED_ZERO_ENABLE");assert.equal(await page.evaluate(()=>window.synthetic.metadataReads),0,"PICKER_UNREAD_METADATA");assert.equal(await page.evaluate(()=>window.synthetic.isEnabledReads),0,"PICKER_UNREAD_ISENABLED");
       }else if(name==="picker-delayed"){
        assert.equal(await modal.locator('[data-wallet-id]').count(),0,"DELAYED_EMPTY_FIRST");await modal.getByRole('button',{name:'Cancel',exact:true}).focus();await page.evaluate(()=>{window.cardano.strangewallet=window.synthetic.otherProvider;});await page.waitForTimeout(2200);assert.equal(await modal.locator('[data-wallet-id="strangewallet"]').count(),1,"DELAYED_PROVIDER_DISCOVERED");const row=modal.locator('[data-wallet-id="strangewallet"]');await row.focus();await row.evaluate(e=>{window.synthetic.originalWalletRow=e;});await page.waitForTimeout(2200);assert.equal(await row.evaluate(e=>e===document.activeElement&&e===window.synthetic.originalWalletRow),true,"DELAYED_STABLE_FOCUS");assert.equal(await page.evaluate(()=>window.synthetic.metadataReads),0,"PICKER_UNREAD_METADATA");await modal.getByRole('button',{name:'Cancel',exact:true}).click();
       }else{
        if(name==="picker-pending-storage"){const other=await context.newPage();await other.goto(origin+'/pool');await other.locator('#delegate [role="status"]').waitFor();await other.evaluate(r=>localStorage.setItem('easy1staking:delegation-recovery',JSON.stringify(r)),fixture.otherTabRecord);await other.close();await page.waitForTimeout(500);assert.equal(await modal.count(),0,"PENDING_STORAGE_CLOSES_PICKER");}
        else{await page.evaluate(r=>localStorage.setItem('easy1staking:delegation-recovery',JSON.stringify(r)),fixture.otherTabRecord);await modal.locator('[data-wallet-id="synthetic"]').click();await page.waitForTimeout(300);assert.equal(await page.evaluate(()=>window.synthetic.enableCalls),0,"PICKER_SELECTION_FRESH_RECOVERY");assert.notEqual((await currentView()).phase,'connecting',"PICKER_SELECTION_NO_CONNECTING");}
        assert.equal((await currentView()).txId,fixture.otherTabRecord.txId,"PICKER_PENDING_ID");assert(await page.locator("#delegate").getByText(fixture.otherTabRecord.txId,{exact:true}).isVisible(),"PICKER_PENDING_ID_VISIBLE");assert(await page.locator("#delegate").getByText(fixture.dismissalCopy.priorNotice,{exact:true}).isVisible(),"PICKER_PENDING_GUIDANCE_VISIBLE");assert.equal(await page.getByRole("button",{name:/^(Connect wallet|Delegate to EASY1)$/}).count(),0,"PICKER_PENDING_NO_NORMAL_ACTION");assert.equal(await page.evaluate(()=>window.synthetic.enableCalls),0,"PENDING_ZERO_ENABLE");
       }
      }else{
       await pickWallet(page);await page.getByRole('button',{name:'Delegate to EASY1',exact:true}).waitFor();assert.equal(await page.getByRole('button',{name:'Delegate to EASY1',exact:true}).count(),1,"READY_DELEGATE_POSITIVE");await page.getByRole('button',{name:'Delegate to EASY1',exact:true}).click();const confirm=page.getByRole('button',{name:'Confirm in wallet',exact:true});await confirm.waitFor();assert.equal(await confirm.count(),1,"REVIEW_CONFIRM_POSITIVE");
       const review=page.getByRole('region',{name:'Delegation review',exact:true}),note=review.getByText(fixture.publicCopy.recovery,{exact:true});assert.equal(await note.count(),1,"REVIEW_NOTE_ONCE");assert(await review.getByText('Exact fee: '+(BigInt(golden.fee)/1000000n)+'.'+(BigInt(golden.fee)%1000000n).toString().padStart(6,'0')+' ADA',{exact:true}).isVisible(),"REVIEW_EXACT_FEE");assert(await review.getByText('Separate registration deposit:',{exact:false}).isVisible(),"REVIEW_DEPOSIT");assert((await review.locator('code').allTextContents()).includes(chain.poolId),"REVIEW_EASY1_DESTINATION");assert(await review.locator('time').getAttribute('dateTime'),"REVIEW_EXPIRY");assert((await page.locator('#delegate').innerText()).includes('Your voting delegation stays unchanged.'),"REVIEW_VOTING_UNCHANGED");
       const ordered=await note.evaluate(n=>{const b=[...n.parentElement.querySelectorAll('button')].find(b=>b.textContent==='Confirm in wallet');return !!(n.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING)&&n.getBoundingClientRect().bottom<=b.getBoundingClientRect().top;});assert(ordered,"REVIEW_NOTE_BEFORE_CONFIRM");
       if(name==="review-content"){await page.screenshot({path:path.join(output,"review-360.png"),fullPage:true});await page.setViewportSize({width:1440,height:1000});await page.screenshot({path:path.join(output,"review-1440.png"),fullPage:true});await page.setViewportSize({width:360,height:800});}
       if(name==="review-navigation"){
        await saveIdentity(page);await confirm.focus();
        const rsc=await appliedPoolRefresh(page,record,poolObserver);assert.equal(rsc.status,200,"FACTS_REFRESH_RSC_APPLIED");await assertIdentity(page,record);record.passiveRefreshFocusRetained=await confirm.evaluate(e=>document.activeElement===e);assert.equal(record.passiveRefreshFocusRetained,true,"PASSIVE_REFRESH_FOCUS_RETAINED");
        for(const width of [1440,360]){await page.setViewportSize({width,height:900});for(const hash of ['', '#delegate','#other']){if(width===360){const headerStake=page.locator("header .nav-pool a.stake-nav");assert(await headerStake.isVisible(),"MOBILE_HEADER_STAKE_VISIBLE");const headerUrl=page.url();await headerStake.click();assert.equal(page.url(),headerUrl,"MOBILE_HEADER_SAME_PATH_URL_UNCHANGED");await assertIdentity(page,record);}await page.evaluate(hash=>history.replaceState(history.state,'','/pool'+hash),hash);for(const kind of ['Stake','Pool']){if(width===360)await page.getByRole('button',{name:/^Menu/}).click();const nav=page.getByRole('navigation',{name:width===360?'Mobile navigation':'Main navigation',exact:true}),link=kind==='Stake'?(width===360?nav.getByRole('link',{name:/Stake with EASY1/}):page.locator('header .nav-pool a.stake-nav')):nav.getByRole('link',{name:'Pool',exact:true});assert(await link.isVisible(),"NAVIGATION_LINK_ACTIONABLE");await link.click();assert.equal(new URL(page.url()).hash,hash,"SAME_PATH_URL_UNCHANGED");if(width===360)assert.equal(await page.getByRole('button',{name:/^Menu/}).getAttribute('aria-expanded'),'false',"MOBILE_MENU_CLOSED");await assertIdentity(page,record);}}}
        await page.setViewportSize({width:1440,height:1000});
        const focusLink=page.locator('header .nav-pool a.stake-nav');await focusLink.scrollIntoViewIfNeeded();await confirm.focus();
        // This boundary prevents the browser's mousedown focus transfer only. The link is visible and clicked by Playwright;
        // native modal inertness is untouched. It isolates the interception's own focus policy from browser focus behavior.
        await focusLink.evaluate(e=>e.addEventListener('mousedown',event=>event.preventDefault(),{once:true}));assert(await focusLink.isVisible(),"FOCUS_BOUNDARY_ACTIONABLE");await focusLink.click();assert.equal(await confirm.evaluate(e=>document.activeElement===e),true,"SENSITIVE_FOCUS_RETAINED");await assertIdentity(page,record);
        await page.evaluate(()=>{history.pushState(history.state,'','/pool#other');history.pushState(history.state,'','/pool#delegate');history.back();});await page.waitForTimeout(500);await assertIdentity(page,record);
        await confirm.focus();
       }
      }
     }
     await noEffects();record.passed=true;console.log('PASS actual /pool '+name);continue;
    }
    if(accountCase){
     accountObserver=await observeAccountEntries(page,record);
     await bindPublicController(page);
     const counts=()=>({...accountObserver.counts}),action=()=>page.getByRole("button",{name:"Delegate to EASY1",exact:true}),confirm=()=>page.getByRole("button",{name:"Confirm in wallet",exact:true});
     let settledPrepareCalls=0;
     const beginStage=(key,domain)=>beginAccountStage(page,record,counts,key,domain,settledPrepareCalls);
     const finishStage=async(stage,ms)=>{const snapshot=await finishAccountStage(page,record,counts,stage,ms);settledPrepareCalls=counts().prepareCall;return snapshot;};
     const runStage=async(key,domain,dispatch,ms)=>{const stage=await beginStage(key,domain);await dispatch();return finishStage(stage,ms);};
     const zero=async(label,prepare=0,build=0)=>{assert.equal(counts().prepare,prepare,label+"_PREPARE");assert.equal(counts().build,build,label+"_BUILD");assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0,label+"_SIGN");assert.equal(record.posts.length,0,label+"_POST");};
     const switchWallet=async(which,refresh=true)=>{const b=which==="B"?alternate:{addressHex:chain.addressHex,funding:chain.fundingId};await page.evaluate(({b,refresh})=>{window.synthetic.address=b.addressHex;window.synthetic.utxo="82825820"+b.funding+"00825839"+b.addressHex+"1a05f5e100";if(refresh){window.synthetic.oracleAction("focus");dispatchEvent(new Event("focus"));}},{b,refresh});};
     const refresh=async()=>{const input="refresh-"+Object.keys(record.inputProgress??{}).length;await armPublicInput(page,input,(await currentView()).account??chain.stakeKeyHash);await page.evaluate(()=>{window.synthetic.oracleAction("focus");dispatchEvent(new Event("focus"));});const observed=await publicInput(page,input);(record.inputProgress??={})[input]=observed;return observed;};
     const held=async()=>{for(const start=Date.now();Date.now()-start<10000;){const h=record.accountHolds?.at(-1);if(h&&!h.releasedAt)return h;await page.waitForTimeout(25);}throw Error("ACCOUNT_HOLD_INSTRUMENT_MISSING");};
     const holdEnable=async()=>{await page.evaluate(()=>{window.synthetic.holdEnable=true;window.synthetic.releaseEnable=undefined;});};
     const releaseEnable=async()=>{await page.waitForFunction(()=>typeof window.synthetic.releaseEnable==="function");await page.evaluate(()=>window.synthetic.releaseEnable());};
     const newSameKey=async(funded=false,wait=true)=>{const input="changed-"+Object.keys(record.inputProgress??{}).length,account=(await currentView()).account;await armPublicInput(page,input,account,["e1"+account]);if(funded)await page.evaluate(()=>{window.synthetic.utxos=[window.synthetic.utxo];});await page.evaluate(()=>{window.synthetic.rewards=["e1"+window.synthetic.address.slice(58)];window.synthetic.oracleAction("focus");dispatchEvent(new Event("focus"));});if(!wait){record.deferredInputKey=input;return;}const observed=await publicInput(page,input);(record.inputProgress??={})[input]=observed;return observed;};
     const pending=async()=>{unseen.add("/txs/"+fixture.otherTabRecord.txId);await page.evaluate(r=>{localStorage.setItem("easy1staking:delegation-recovery",JSON.stringify(r));window.synthetic.oracleAction("storage");dispatchEvent(new StorageEvent("storage",{key:"easy1staking:delegation-recovery"}));},fixture.otherTabRecord);};
     const heldBoundary=async(h,kind,dispatch)=>{
      const asynchronous=["revision","return-A","dispose"].includes(kind),before=counts();
      assert(!h.releasedAt&&h.binding?.id&&h.stageEntry,"INSTRUMENT_HELD_BOUNDARY_BINDING");
      await page.evaluate(({binding,asynchronous,kind})=>{const s=window.synthetic,o=s.sourceOracles,event=s.providerEvents.find(x=>x.id===binding.id);if(!event||event.path!==binding.path||event.document!==o.document||event.abortAt!==undefined)throw Error("INSTRUMENT_HELD_REQUEST_NOT_LIVE");
       const b={id:event.id,document:o.document,requestAt:event.pageAt,sourceAt:event.sourceAt,actionAt:null,abortAt:null,released:false,task:false,view:null,sameDocument:true,asynchronous,dispose:kind==="dispose",detachAt:null,selector:kind==="dispose"?'a[aria-label="easy1staking home"]':'#delegate button'};o.boundaries.push(b);o.active=b;
      },{binding:h.binding,asynchronous,kind});
      await dispatch();
      const read=()=>page.evaluate(()=>{const o=window.synthetic.sourceOracles,b=o.active;return{...b,pageNow:performance.now(),sameDocument:b.document===o.document&&o.documentReference===document};});
      let observed=await read();assert(Number.isFinite(observed.actionAt),"INSTRUMENT_ACTION_DISPATCH_MISSING");
      const windowMs=oracleKit.missWindow(observed.pageNow-observed.requestAt,asynchronous);assert(windowMs>0,"INSTRUMENT_MISS_READ_LIFETIME");const started=performance.now();
      while(!observed.task&&performance.now()-started<windowMs){await new Promise(resolve=>setTimeout(resolve,20));observed=await read();}
      const stageAge=Date.now()-h.stageEntry.at,group=h.sourceEntry.kind==="automatic"?record.accountEntries.events.filter(x=>x.label==="group"&&x.at<=h.stageEntry.at).at(-1):null;
      const ack={id:h.binding.id,document:h.binding.document,age:stageAge,hostClock:"Date.now",acknowledgedAt:Date.now(),pageRequestAgeAtMiss:observed.pageNow-observed.requestAt,groupAge:group?Date.now()-group.at:null,pageDeadline:h.stageEntry.deadline};
      assert(!h.releasedAt&&stageAge>=0&&stageAge<30000&&(!group||ack.groupAge>=0&&ack.groupAge<30000)&&(!h.sourceEntry.kind||h.sourceEntry.kind!=="automatic"||group),"INSTRUMENT_STAGE_GROUP_DEADLINE_EXCLUDED");
      if(observed.abortAt!==null){assert(oracleKit.cancellation(observed,ack),"INSTRUMENT_EXACT_PRE_RELEASE_CANCELLATION");h.boundary={kind:"cancelled",page:observed,host:ack,hostEntriesAfterCallback:counts()};}
      else{assert(observed.sameDocument&&ack.pageRequestAgeAtMiss>=0&&ack.pageRequestAgeAtMiss<9000,"INSTRUMENT_MISS_REQUEST_EXPIRED");calibrationBound("A");h.boundary={kind:"miss",page:observed,host:ack,hostEntriesBeforeRelease:counts()};}
      // The host has received and recorded the exact abort (or a live missed-abort result)
      // before this second page age reading and the single release of this route.
      const releaseReading=await read();h.boundary.preRelease={pageRequestAge:releaseReading.pageNow-releaseReading.requestAt,pageSourceAge:releaseReading.pageNow-releaseReading.sourceAt,sameDocument:releaseReading.sameDocument,hostAt:Date.now()};
      assert(releaseReading.sameDocument&&h.boundary.preRelease.pageRequestAge>=0&&h.boundary.preRelease.pageRequestAge<9000&&h.boundary.preRelease.pageSourceAge>=0&&h.boundary.preRelease.pageSourceAge<8000,"INSTRUMENT_READ_LIVE_THROUGH_RELEASE");
      await page.evaluate(()=>{window.synthetic.sourceOracles.active.released=true;});h.release();
      if(h.boundary.kind==="miss"){
       const endpoint=await observeUntil(()=>publicSnapshot(page),s=>s.view&&(["ready","review"].includes(s.view.phase)||s.view.stakeBalance==="2340000"||counts().prepareCall>before.prepareCall||counts().completion>before.completion),calibrationBound("A"),"MISSED_ABORT_FORBIDDEN_CONTINUATION");
       assert(!/TIMEOUT/.test(endpoint.value.view.failureReason??""),"INSTRUMENT_READ_TIMEOUT_NOT_PUBLICATION");h.boundary.forbidden={snapshot:endpoint.value,hostEntries:counts()};return endpoint.value;
      }
      return observed.view;
     };
     if(name==="account-instrument"){
      const before=await publicSnapshot(page),entries=counts();assert.equal(before.view.phase,"disconnected","INSTRUMENT_PREPARE_CALIBRATION_DISCONNECTED");
      record.prepareCallCalibration=await page.evaluate(async()=>{const s=window.synthetic;await s.publicController.prepare();await new Promise(resolve=>queueMicrotask(resolve));return s.oracleSnapshot();});
      const after=record.prepareCallCalibration;assert.equal(counts().prepareCall-entries.prepareCall,1,"INSTRUMENT_TRUE_PREPARE_CALL_RESPONDS_BEFORE_ADMISSION");for(const key of ["prepare","source","build","walletRead"])assert.equal(counts()[key]-entries[key],0,"INSTRUMENT_DISCONNECTED_ZERO_"+key);
      for(const key of ["phase","message","account"])assert.equal(after.view[key],before.view[key],"INSTRUMENT_DISCONNECTED_PUBLIC_"+key);assert.deepEqual(after.page,before.page,"INSTRUMENT_DISCONNECTED_ZERO_EFFECTS");assert.equal(record.posts.length,0,"INSTRUMENT_DISCONNECTED_ZERO_POST");
      settledPrepareCalls=counts().prepareCall;
     }
     const initialOutcome=await runStage("initial","assessment",()=>pickWallet(page)),initial=initialOutcome.view;record.accountInitial={view:initial,counts:counts(),owned:initialOutcome};
     assert.equal(initial.stakeAddress,account,"ACCOUNT_INITIAL_BOUND_IDENTITY");
     if(name.startsWith("account-family-")){assert.equal(initial.phase,"unavailable","ELIGIBLE_PASSIVE_REFUSAL_QUIET");assert.equal(initial.failureReason,"source:"+name.slice("account-family-".length),"ELIGIBLE_PASSIVE_REFUSAL_CODE");assert(initial.canReassess,"ELIGIBLE_PASSIVE_REFUSAL_ACTION");}
     if(name.startsWith("account-hard-")){assert.equal(initial.failureReason,"source:"+(name.includes("nofunds")?"NO_FUNDS":"INELIGIBLE"),"INITIAL_HARD_REFUSAL_SPECIFIC");assert.equal(initial.canReassess,false,"INITIAL_HARD_REFUSAL_NO_ACTION");}
     if(name==="account-excluded-parameters")assert.equal(initial.failureReason,"source:PARAMETERS","EXCLUDED_HARD_SOURCE_SPECIFIC");
     if(["account-quiet-recover","account-prepare-fresh","account-post-show-cancel"].includes(name))assert(initial.canReassess,"QUIET_RECOVERY_START_ACTION");
     if(name==="account-click-utxo")assert(initial.canReassess,"OWNED_UTXO_START_ACTION");
     await projectAccountDom(page,record,initialOutcome,"initial");
     if(name==="account-instrument"){
      const outcome=await runStage("instrument-prepare","preparation",()=>action().click());assert.equal(counts().prepareCall,2,"TRUE_PREPARE_CALL_OFFSET_VISIBLE");assert.equal(counts().prepare,1,"PREPARE_ENTRY_RESPONDS");assert.equal(counts().build,1,"BUILD_ENTRY_RESPONDS");assert.equal(counts().source,2,"SOURCE_ENTRY_RESPONDS");assert.equal(counts().stage,1,"SOURCE_STAGE_ENTRY_RESPONDS");assert.equal(counts().walletRead,2,"WALLET_RECHECK_ENTRY_RESPONDS");assert.equal(counts().completion,1,"COMPLETION_ENTRY_RESPONDS");await zero("INSTRUMENT_REVIEW",1,1);await projectAccountDom(page,record,outcome,"instrument-review");
     }else if(name.startsWith("account-family-")){
      const code=name.slice("account-family-".length),outcome=await runStage("family-repeat","assessment",()=>action().click()),v=outcome.view;assert.equal(v.phase,"refused","DELIBERATE_REPEAT_SPECIFIC");assert.equal(v.failureReason,"source:"+code,"DELIBERATE_REPEAT_CODE");assert(!v.canReassess,"DELIBERATE_REPEAT_NO_QUIET_AUTHORITY");await zero("REFUSAL_FAMILY");assert.equal(counts().source,2,"PROVIDER_REFUSAL_NOT_RESTARTED");await projectAccountDom(page,record,outcome,"family-repeat");if(code==="TIMEOUT")await page.waitForTimeout(1200); // Late route drain only; the owned refusal already decided.
     }else if(name==="account-wallet-failure-origin"){
      const failed=await runStage("wallet-failure","failure",()=>page.evaluate(()=>{window.synthetic.failReads=true;dispatchEvent(new Event("focus"));}));assert.equal(failed.view.phase,"refused","OWNER_FAILED_ORIGINAL_REFUSAL");assert.equal(failed.view.stakeAddress,null,"OWNER_FAILED_DROPS_PERSONAL_DATA");await projectAccountDom(page,record,failed,"wallet-failure");
      await page.evaluate(()=>window.synthetic.failReads=false);await refresh();const get=record.http.length;await newSameKey();assert.equal((await currentView()).canReassess,false,"WALLET_FAILURE_NEW_REVISION_STAYS_BLOCKED");assert.equal(record.http.length,get,"WALLET_FAILURE_NEW_REVISION_ZERO_GET");await zero("WALLET_FAILURE_ORIGIN");
     }else if(name==="account-excluded-parameters"){
      const get=record.http.length;
      await newSameKey();assert.equal((await currentView()).canReassess,false,"EXCLUDED_NEW_REVISION_STAYS_HARD");
      await armPublicInput(page,"excluded-second",chain.stakeKeyHash,["e1"+chain.stakeKeyHash,"e1"+chain.otherHash]);await page.evaluate(({a,b})=>{window.synthetic.rewards=["e1"+a,"e1"+b];dispatchEvent(new Event("focus"));},{a:chain.stakeKeyHash,b:chain.otherHash});(record.inputProgress??={})["excluded-second"]=await publicInput(page,"excluded-second");
      assert.equal((await currentView()).canReassess,false,"EXCLUDED_SECOND_REVISION_STAYS_HARD");assert.equal(record.http.length,get,"EXCLUDED_REVISION_ZERO_GET");await zero("EXCLUDED_HARD_POLICY");
     }else if(name==="account-copy-current"){
      await page.getByRole("button",{name:"Copy stake address",exact:true}).click();
      await page.evaluate(({account,alternate})=>{const copy=[...document.querySelectorAll("#delegate button")].find(x=>x.textContent==="Copy stake address");let fiber=Object.entries(document.getElementById("delegate")).find(([k])=>k.startsWith("__reactFiber$"))[1];for(;fiber;fiber=fiber.return)for(let h=fiber.memoizedState;h;h=h.next){const c=h.memoizedState?.current;if(c?.getView&&c?.approve){let done=false;c.subscribe(()=>{if(!done&&c.getView().stakeAddress===alternate){done=true;window.synthetic.copyCurrentLandmark={rendered:document.querySelector("[data-stake-address]")?.textContent,current:c.getView().stakeAddress};copy.click();}});return;}}throw Error("CONTROLLER_REF_NOT_FOUND");},{account,alternate:alternate.account});
      const copied=await runStage("copy-switch","assessment",()=>switchWallet("B"));assert.deepEqual(await page.evaluate(()=>window.synthetic.copies),[account,alternate.account],"COPY_READS_CLICK_TIME_CONTROLLER_IDENTITY");const landmark=await page.evaluate(()=>window.synthetic.copyCurrentLandmark);assert.equal(landmark.rendered,account,"COPY_STALE_RENDER_WITNESS");assert.equal(landmark.current,alternate.account,"COPY_CURRENT_VIEW_WITNESS");await zero("COPY_ONLY");await projectAccountDom(page,record,copied,"copy-switch");
     }else if(name.startsWith("account-hard-")){
      const code=name.includes("nofunds")?"NO_FUNDS":"INELIGIBLE";
      const n=record.http.length;await refresh();assert.equal((await currentView()).canReassess,false,"SAME_REVISION_HARD_REFUSAL_NO_ACTION");assert.equal(record.http.length,n,"SAME_REVISION_HARD_ZERO_GET");
      await newSameKey(name.endsWith("funded"));const v=await currentView();assert.equal(v.phase,"unavailable","NEW_REVISION_PASSIVE_HARD_OUTDATED");assert.equal(v.failureReason,null,"OUTDATED_NOT_FABRICATED_SOURCE_CODE");assert(v.canReassess,"NEW_REVISION_PASSIVE_HARD_ACTION");assert.equal(record.http.length,n,"NEW_REVISION_SAME_KEY_ZERO_GET");
      const repeated=await runStage("hard-repeat","coupled",()=>action().click());if(name.endsWith("funded")){assert.equal(repeated.view.phase,"review","FUNDED_HARD_NEIGHBOR_REVIEW");await zero("FUNDED_NEIGHBOR",1,1);}else{assert.equal(repeated.view.failureReason,"source:"+code,"REPEATED_HARD_REFUSAL_SPECIFIC");assert.equal(repeated.view.canReassess,false,"REPEATED_HARD_NO_ACTION");await zero("HARD_REPEAT");}await projectAccountDom(page,record,repeated,"hard-repeat");
     }else if(name==="account-guarded-origin"){
      st.accountFailure="TRANSPORT";const guarded=await runStage("guarded-prepare","preparation",()=>action().click()),v=guarded.view;assert.equal(v.failureReason,"source:TRANSPORT","GUARDED_NORMALIZED_SOURCE_REASON");assert.equal(v.canReassess,false,"GUARDED_SOURCE_STOP_CANNOT_OFFER");const projection=await projectAccountDom(page,record,guarded,"guarded-prepare");await noInvitation(page,"GUARDED_REFUSAL",record,null,projection);await retryDomAssertion(page,record,"guarded-no-delegate",projection,async()=>assert.equal(await action().count(),0,"GUARDED_SOURCE_STOP_NO_DELEGATE"));await newSameKey();assert.equal((await currentView()).canReassess,false,"GUARDED_NEW_REVISION_STAYS_BLOCKED");await zero("GUARDED_ORIGIN",1,0);
     }else if(name==="account-deliberate-pre-read-pending"){
      const before=await page.evaluate(()=>({enable:window.synthetic.enableCalls,reads:window.synthetic.walletReads})),readEntries=counts().walletRead;
      await page.evaluate(record=>{const s=window.synthetic,c=s.publicController,observer=window.syntheticOracleFactory().readyOnce(c,v=>v.phase==="assessing",()=>{localStorage.setItem("easy1staking:delegation-recovery",JSON.stringify(record));dispatchEvent(new StorageEvent("storage",{key:"easy1staking:delegation-recovery"}));},()=>s.oracleSnapshot());s.sourceOracles.continuations.preReadPending=observer.record;s.oracleCleanups.push(()=>observer.stop());},fixture.otherTabRecord);
      await action().click();record.preReadPendingContinuation=await readyContinuation(page,"preReadPending");assert.deepEqual(await page.evaluate(()=>({enable:window.synthetic.enableCalls,reads:window.synthetic.walletReads})),before,"PRE_READ_PENDING_ZERO_WALLET_RECHECK");assert.equal(counts().walletRead,readEntries,"PRE_READ_PENDING_ZERO_RECHECK_ENTRY");assert.equal(record.preReadPendingContinuation.continuation.view.recovery.status,"pending","PRE_READ_PENDING_RECOVERY_PRIMARY");assert.equal(counts().source,1,"PRE_READ_PENDING_ZERO_NEW_SOURCE");await zero("PRE_READ_PENDING");
     }else if(name==="account-quiet-recover"||name==="account-prepare-fresh"||name==="account-post-show-cancel"){
      st.accountFailure=null;
      const stage=name==="account-post-show-cancel"?null:await beginStage("quiet-chain","coupled"),beforeDom=stage?.beforeDom??await page.evaluate(accountDomSnapshot);
      if(name!=="account-quiet-recover")await armReadyContinuation(page,name,null,name==="account-post-show-cancel"?"cancel":alternate);
      const started=performance.now();await action().click();let snapshot;
      if(name==="account-post-show-cancel"){
       record.readyContinuation=await readyContinuation(page,name);snapshot=record.readyContinuation.continuation;record.continuationHostEntries=counts();
       assert.equal(counts().prepareCall,0,"POST_SHOW_CONTINUATION_NO_PREPARE_CALL");
      }else if(name==="account-prepare-fresh"){
       record.readyContinuation=await readyContinuation(page,name);
       snapshot=await finishStage(stage,calibrationBound("Q"));
      }else snapshot=await finishStage(stage,45000);
      snapshot.beforeDom=beforeDom;
      const ended=performance.now(),v=snapshot.view;record.ownedPrepareOutcome={snapshot,entries:counts(),reviewDom:await confirm().count(),boundMs:name==="account-prepare-fresh"?calibrationBound("Q"):null};
      if(name==="account-quiet-recover"){
       assert.equal(v.phase,"review","DELIBERATE_SAME_CREDENTIAL_REVIEW");assert.equal(counts().source,3,"DELIBERATE_PLUS_LOCKED_FRESH_SOURCE");assert.equal(counts().walletRead,3,"DELIBERATE_AND_LOCKED_RECHECK_ENTRIES_RESPOND");await zero("QUIET_RECOVERY",1,1);
       record.calibration={kind:"Q",clock:"host.performance.now",start:started,end:ended,durationMs:ended-started,snapshot,account:chain.stakeKeyHash,entries:counts()};oracleKit.bound(record.calibration.durationMs);await projectAccountDom(page,record,snapshot,"quiet-review");
      }else{
       assert.equal(record.readyContinuation.fired,1,"INSTRUMENT_PUBLIC_READY_SWITCH_ONCE");assert.equal(v.phase,"refused","DELIBERATE_CHAIN_NO_STALE_REVIEW");assert.equal(v.failureReason,name==="account-prepare-fresh"?"stop:changed":"stop:cancel-idle","DELIBERATE_CHAIN_EXACT_REFUSAL");
       if(name==="account-prepare-fresh"){assert.equal(v.account,alternate.credential,"PREPARE_COMPLETED_CURRENT_B");assert.equal(counts().prepareCall,1,"PREPARE_TRUE_CALL_ONCE");assert.equal(counts().source,2,"PREPARE_FRESH_SOURCE_EXACT");assert.equal(counts().walletRead,3,"PREPARE_FRESH_RECHECK_EXACT");}
       assert.equal(v.review,null,"DELIBERATE_CHAIN_NO_REVIEW_OBJECT");await zero("DELIBERATE_CHAIN_GUARD",name==="account-prepare-fresh"?1:0,0);const projection=await projectAccountDom(page,record,snapshot,"quiet-refusal");await retryDomAssertion(page,record,"quiet-no-review",projection,async()=>assert.equal(await confirm().count(),0,"DELIBERATE_CHAIN_NO_REVIEW_DOM"));
      }
     }else if(name==="account-refresh-grace"||name==="account-grace-expiry"){
      const get=record.http.length;await page.evaluate(()=>{window.synthetic.savedDelegate=[...document.querySelectorAll("#delegate button")].find(x=>x.textContent==="Delegate to EASY1");window.synthetic.savedCopy=[...document.querySelectorAll("#delegate button")].find(x=>x.textContent==="Copy stake address");});
      for(let cycle=0;cycle<(name==="account-refresh-grace"?2:1);cycle++){
       const focus=cycle===0?action():page.getByRole("button",{name:"Copy stake address",exact:true});await focus.focus();await holdEnable();if(name==="account-grace-expiry")await page.evaluate(()=>window.synthetic.holdNetwork=true);const input="grace-"+cycle;await armPublicInput(page,input,chain.stakeKeyHash);const graceStarted=performance.now();await page.evaluate(()=>dispatchEvent(new Event("focus")));await page.waitForFunction(()=>typeof window.synthetic.releaseEnable==="function");
       assert.equal(await page.evaluate(cycle=>document.activeElement===(cycle===0?window.synthetic.savedDelegate:window.synthetic.savedCopy),cycle),true,"SAME_REVISION_REFRESH_FOCUS_RETAINED");assert.equal(await page.evaluate(()=>window.synthetic.savedDelegate.isConnected&&window.synthetic.savedCopy.isConnected),true,"SAME_REVISION_ACTION_NODES_RETAINED");
       if(name==="account-grace-expiry"){await page.waitForTimeout(5000);await releaseEnable();await page.waitForFunction(()=>typeof window.synthetic.releaseNetwork==="function");await page.waitForTimeout(5300);const v=await currentView();record.graceHeldPrefix={elapsedMs:performance.now()-graceStarted,view:v,networkHeld:await page.evaluate(()=>typeof window.synthetic.releaseNetwork==="function"&&window.synthetic.networkReleasedAt===undefined)};assert.equal(v.phase,"waiting","GRACE_EXPIRY_TRUTHFUL_WAITING");assert.equal(v.stakeAddress,null,"GRACE_EXPIRY_NO_OLD_PERSONAL_DATA");assert.equal(v.failureReason,null,"GRACE_EXPIRY_NO_WALLET_TIMEOUT");await page.evaluate(()=>window.synthetic.releaseNetwork());}
       else await releaseEnable();const observed=await publicInput(page,input),v=observed.observed.view;(record.inputProgress??={})[input]=observed;assert.equal(v.phase,"ready","SAME_REVISION_PRESENTATION_RESTORED");assert.equal(v.stakeBalance,"100000000","SAME_REVISION_BALANCE_RETAINED");assert.equal(record.http.length,get,"SAME_REVISION_REFRESH_ZERO_GET");await projectAccountDom(page,record,{...observed.observed,beforeDom:observed.beforeDom},input);
      }await zero("REFRESH_ONLY");
     }else if(name==="account-storage-unrelated"){
      const n=record.http.length;await action().focus();for(const key of ["unrelated","easy1staking:delegation-recovery:probe:synthetic"]){await page.evaluate(key=>dispatchEvent(new StorageEvent("storage",{key})),key);const v=await currentView();assert(v.canReassess,"UNRELATED_STORAGE_QUIET_ACTION_RETAINED");assert.equal(v.failureReason,initial.failureReason,"UNRELATED_STORAGE_ORIGIN_RETAINED");assert.equal(await action().evaluate(e=>e===document.activeElement),true,"UNRELATED_STORAGE_FOCUS_RETAINED");assert.equal(v.stakeAddress,account,"UNRELATED_STORAGE_IDENTITY_RETAINED");assert.equal(record.http.length,n,"UNRELATED_STORAGE_ZERO_GET");}await zero("UNRELATED_STORAGE");
     }else if(name==="account-click-utxo"){
      st.accountFailure=null;const stage=await beginStage("utxo-click","coupled");await holdEnable();await action().click();await page.waitForFunction(()=>typeof window.synthetic.releaseEnable==="function");
      s.routes.get("/addresses/"+address+"/utxos")[0].output_index=1;s.routes.get(`/txs/${chain.fundingId}/utxos`).outputs[0].output_index=1;
      await page.evaluate(()=>window.synthetic.utxo=window.synthetic.utxo.replace("00825839","01825839"));await releaseEnable();const outcome=await finishStage(stage);assert.equal(outcome.view.phase,"review","OWNED_SAME_CREDENTIAL_UTXO_REVISION_REVIEW");await zero("OWNED_UTXO",1,1);assert.equal(counts().group,0,"OWNED_UTXO_NO_AUTOMATIC_GROUP");await projectAccountDom(page,record,outcome,"utxo-review");
     }else if(name.startsWith("account-click-")||name.startsWith("account-summary-")){
      const stage=await beginStage("changed-summary","assessment");
      if(name==="account-click-eligible")await armReadyContinuation(page,name,alternate.credential,null);
      st.accountFailure=null;await holdEnable();await action().click();await page.waitForFunction(()=>typeof window.synthetic.releaseEnable==="function");await switchWallet("B",false);
      if(name.endsWith("easy1")){const row=s.routes.get("/accounts/"+alternate.account);row.pool_id=chain.poolId;s.txs[alternate.registration].delegation_count=1;s.routes.set(`/txs/${alternate.registration}/delegations`,[{cert_index:0,address:alternate.account,pool_id:chain.poolId,active_epoch:666}]);s.routes.set("/accounts/"+alternate.account+"/delegations",[{...s.history(chain.registrationId),tx_hash:alternate.registration,pool_id:chain.poolId,amount:"0",active_epoch:666}]);}
      if(name.endsWith("quiet"))st.accountFailure="TRANSPORT";
      if(name.endsWith("hard"))s.routes.set("/pools/retiring",[{pool_id:chain.poolId,epoch:666}]);
      const interrupt=name.startsWith("account-summary-");if(interrupt)st.accountHold={};await releaseEnable();
      if(interrupt){const h=await held(),kind=name.split("-").at(-1),snapshot=await heldBoundary(h,kind,async()=>{if(kind==="cancel")await page.getByRole("button",{name:"Cancel here",exact:true}).click();else if(kind==="disconnect")await page.getByRole("button",{name:"Disconnect wallet",exact:true}).click();else if(kind==="pending")await pending();else await newSameKey(false,false);});if(record.deferredInputKey)(record.inputProgress??={})[record.deferredInputKey]=await publicInput(page,record.deferredInputKey);record.heldOutcome=snapshot;assert.notEqual(snapshot.view.stakeBalance,"2340000","CANCELLED_SUMMARY_NO_LATE_PERSONAL_RESULT");assert.notEqual(snapshot.view.phase,"ready","CANCELLED_SUMMARY_NO_LATE_READY");await zero("SUMMARY_INTERRUPTED");}
      else{let outcome;if(name==="account-click-eligible"){record.readyContinuation=await readyContinuation(page,name);outcome={...record.readyContinuation.continuation,beforeDom:stage.beforeDom};record.continuationHostEntries=counts();assert.equal(counts().prepareCall,0,"CLICK_CHANGED_FIRST_CLICK_PREPARE_CALL");}else outcome=await finishStage(stage);
       const v=outcome.view;assert.equal(v.stakeAddress,alternate.account,"CLICK_CHANGED_B_CURRENT_IDENTITY");assert.equal(v.stakeBalance,name.endsWith("quiet")||name.endsWith("hard")?null:"2340000","CLICK_CHANGED_B_CURRENT_BALANCE");await zero("CLICK_CHANGED_FIRST_CLICK");
       if(name.endsWith("easy1"))assert.equal(v.stakingStatus,"EASY1","CLICK_CHANGED_EASY1_THANKS");else if(name.endsWith("quiet"))assert(v.canReassess,"CLICK_CHANGED_QUIET_ORIGIN");else if(name.endsWith("hard")){assert.equal(v.failureReason,"source:INELIGIBLE","CLICK_CHANGED_HARD_SPECIFIC");assert.equal(v.canReassess,false,"CLICK_CHANGED_HARD_NO_ACTION");}
       const projection=await projectAccountDom(page,record,outcome,"changed-summary");await retryDomAssertion(page,record,"changed-summary-no-review",projection,async()=>assert.equal(await confirm().count(),0,"CLICK_CHANGED_NO_REVIEW_BEFORE_SECOND"));
       const before=counts(),refreshed=await refresh();assert.equal(counts().group,before.group,"SUMMARY_COMPLETION_SUPPRESSES_AUTOMATIC_GROUP");assert.equal(counts().source,before.source,"SUMMARY_COMPLETION_REFRESH_ZERO_SOURCE");assert.equal(refreshed.observed.view.stakingStatus,v.stakingStatus,"SUMMARY_REFRESH_STATUS_PRESERVED");const refreshProjection=await projectAccountDom(page,record,{...refreshed.observed,beforeDom:refreshed.beforeDom},"summary-refresh");
       if(name.endsWith("eligible")){const second=await runStage("eligible-second-click","preparation",()=>action().click());assert.equal(second.view.phase,"review","CLICK_CHANGED_SECOND_CLICK_REVIEW");assert.equal(second.view.account,alternate.credential,"CLICK_CHANGED_SECOND_CLICK_ACCOUNT");assert(second.view.review?.account===alternate.credential&&second.view.review.poolId===chain.poolId,"CLICK_CHANGED_SECOND_CLICK_REVIEW_OBJECT");await zero("CLICK_CHANGED_SECOND_CLICK",1,1);await projectAccountDom(page,record,second,"eligible-second-review");}else if(name.endsWith("easy1"))await retryDomAssertion(page,record,"easy1-no-delegate",refreshProjection,async()=>assert.equal(await action().count(),0,"CLICK_CHANGED_EASY1_NO_DELEGATE"));}
     }else if(name.startsWith("account-deliberate-")||name.startsWith("account-connect-replace")||name.startsWith("account-automatic-")&&name!=="account-automatic-cadence"){
      const initialConnect=name.startsWith("account-connect-"),automatic=name.startsWith("account-automatic-"),replacement=name.includes("replace"),exhaust=name.endsWith("exhaust")||name.endsWith("waiting"),deadline=name.endsWith("deadline");
      st.accountFailure=null;st.accountHold={};
      if(initialConnect)await page.getByRole("button",{name:"Disconnect wallet",exact:true}).click();
      const stage=replacement||deadline?initialConnect||automatic||exhaust||deadline?await beginStage("replacement-assessment","assessment"):await beginStage("replacement-prepare","coupled"):null;
      if(initialConnect)await pickWallet(page);
      else if(automatic)await switchWallet("B");else await action().click();
      const h=await held();const before=counts();let boundarySnapshot=null,finalReadRecord=null;
      if(replacement){await refresh();h.release();if(exhaust){st.accountHold={};const next=await held();
       if(automatic){st.finalReadDiagnostic=null;st.finalReadError=null;st.finalReadArmed=true;record.finalReadArm=await page.evaluate(binding=>window.syntheticOracleFactory().armFinal(window.synthetic.sourceOracles,binding),next.binding);st.finalReadBinding=record.finalReadArm;}
       if(name.endsWith("waiting")){await armPublicInput(page,"replacement-waiting-return",alternate.credential);await holdEnable();await page.evaluate(()=>dispatchEvent(new Event("focus")));await page.waitForFunction(()=>typeof window.synthetic.releaseEnable==="function");}else await refresh();next.release();
       if(automatic){finalReadRecord=(await observeUntil(()=>{record.finalReadDiagnostic=st.finalReadDiagnostic;oracleKit.checkFinalDiagnostic(st,st.finalReadBinding);return page.evaluate(()=>window.synthetic.sourceOracles.finalReads.at(-1)??null);},r=>r?.task,15000,"FINAL_READ_RUNTIME_CONTINUATION")).value;record.finalRead=finalReadRecord;
        assert(finalReadRecord.armed&&st.finalReadIdentity&&st.finalReadIdentity.sourceAt===next.binding.sourceAt&&finalReadRecord.id>next.binding.id&&finalReadRecord.sourceAt===next.binding.sourceAt&&oracleKit.finalRead(finalReadRecord,st.finalReadIdentity.id),"INSTRUMENT_FINAL_READ_DONE_RELEASE_TASK_REQUEST");boundarySnapshot=finalReadRecord.view;}
      }}
      else if(deadline){await page.evaluate(()=>window.synthetic.clockDeltaMs+=35001);h.release();}
      else{const kind=name.endsWith("return-A")?"return-A":name.endsWith("status")?"pending":name.split("-").at(-1);boundarySnapshot=await heldBoundary(h,kind,async()=>{
       if(kind==="cancel")await page.getByRole("button",{name:"Cancel here",exact:true}).click();else if(kind==="disconnect")await page.getByRole("button",{name:"Disconnect wallet",exact:true}).click();else if(kind==="pending")await pending();else if(kind==="return-A")await switchWallet("A");else if(kind==="dispose"){await page.locator('a[aria-label="easy1staking home"]').first().click();await page.locator("#delegate").waitFor({state:"detached"});}else await newSameKey(false,false);
      });if(name.endsWith("status"))await page.getByRole("button",{name:"Check status",exact:true}).click();}
      if(record.deferredInputKey)(record.inputProgress??={})[record.deferredInputKey]=await publicInput(page,record.deferredInputKey);
      if(!boundarySnapshot)boundarySnapshot=await finishStage(stage);if(stage)boundarySnapshot.beforeDom=stage.beforeDom;const v=boundarySnapshot.view;record.accountEnding={view:v,before,after:counts(),boundarySnapshot};
      if(replacement&&!exhaust){if(initialConnect||automatic)assert.equal(v.phase,"ready","OWNED_REPLACEMENT_RESTART_CURRENT_RESULT");else assert.equal(v.phase,"review","DELIBERATE_REPLACEMENT_RESTART_REVIEW");assert.equal(counts().source-before.source,automatic||initialConnect?1:2,"ONE_REPLACEMENT_SOURCE_RESTART");await zero("REPLACEMENT_RESTART",initialConnect||automatic?0:1,initialConnect||automatic?0:1);await projectAccountDom(page,record,boundarySnapshot,"replacement-result");}
      else if(exhaust||deadline){if(name.endsWith("waiting")){assert.equal(v.phase,"waiting","REPLACEMENT_WITHOUT_OBSERVATION_BOUNDED_WAITING");assert.equal(v.canReassess,false,"WAITING_NO_UNOBSERVED_AUTHORITY");await projectAccountDom(page,record,boundarySnapshot,"replacement-waiting");assert(await page.getByRole("button",{name:"Change wallet",exact:true}).isVisible(),"WAITING_CHANGE_WALLET_AVAILABLE");await releaseEnable();const observed=await publicInput(page,"replacement-waiting-return");(record.inputProgress??={})["replacement-waiting-return"]=observed;assert(observed.observed.view.canReassess,"RETURNED_OBSERVATION_RESTORES_ACTION");await projectAccountDom(page,record,{...observed.observed,beforeDom:observed.beforeDom},"replacement-return");}else assert.equal(v.phase,"unavailable","BOUNDED_REPLACEMENT_ACTIONABLE_FALLBACK");assert.equal(v.failureReason,null,"REPLACEMENT_POLICY_NOT_PROVIDER_REFUSAL");if(!name.endsWith("waiting"))assert(v.canReassess,"REPLACEMENT_FALLBACK_WORKING_ACTION");await zero("REPLACEMENT_FALLBACK");if(!name.endsWith("waiting"))await projectAccountDom(page,record,boundarySnapshot,"replacement-fallback");}
      else{assert.notEqual(v.phase,"review","HELD_DELIBERATE_NO_LATE_REVIEW");assert.notEqual(v.phase,"ready","HELD_DELIBERATE_NO_LATE_READY");if(name.endsWith("return-A")){assert.equal(v.stakeAddress,account,"RAPID_A_B_A_CURRENT_ADDRESS");assert.equal(v.stakingStatus,null,"RAPID_A_B_A_NO_PRIOR_LOYALTY");assert(v.canReassess,"RAPID_A_B_A_ACTIONABLE_POLICY");}await zero("HELD_DELIBERATE_CANCELLED");}
      assert((record.accountHolds||[]).every(x=>x.heldAt&&x.releasedAt&&!x.instrumentTimeout),"HELD_SOURCE_REAL_RELEASE_LANDMARKS");
     }else if(name==="account-automatic-cadence"){
      const before=counts(),started=performance.now(),accepted=await runStage("cadence-first-B","assessment",()=>switchWallet("B"),45000),ended=performance.now();
      assert.equal(accepted.view.stakeAddress,alternate.account,"AUTOMATIC_CHANGED_CREDENTIAL_CURRENT");assert.equal(accepted.view.phase,"ready","AUTOMATIC_CALIBRATION_ACCEPTED_READY");assert.equal(counts().group-before.group,1,"ONE_AUTOMATIC_GROUP");assert.equal(counts().source-before.source,1,"ONE_AUTOMATIC_SOURCE_COMPLETION");assert.equal(counts().completion-before.completion,1,"ONE_ACCEPTED_AUTOMATIC_COMPLETION");
      record.calibration={kind:"A",clock:"host.performance.now",start:started,end:ended,durationMs:ended-started,snapshot:accepted,account:alternate.credential,beforeEntries:before,entries:counts(),completionEntry:record.accountEntries.events.filter(x=>x.label==="completion").at(-1)};oracleKit.bound(record.calibration.durationMs);await projectAccountDom(page,record,accepted,"cadence-first-B");
      const get=record.http.length;await armPublicInput(page,"cadence-return-A",chain.stakeKeyHash);await switchWallet("A");const returned=await publicInput(page,"cadence-return-A");(record.inputProgress??={})["cadence-return-A"]=returned;assert.equal(returned.observed.view.stakingStatus,null,"RAPID_A_B_A_NO_LOYALTY_REVIVAL");assert(returned.observed.view.canReassess,"AUTOMATIC_COOLDOWN_ACTIONABLE");assert.equal(record.http.length,get,"AUTOMATIC_CADENCE_NO_GET_BEFORE_60000");await projectAccountDom(page,record,{...returned.observed,beforeDom:returned.beforeDom},"cadence-return-A");
      await page.evaluate(()=>window.synthetic.clockDeltaMs+=60001);const second=await runStage("cadence-second-B","assessment",()=>switchWallet("B"));assert.equal(counts().group-before.group,2,"AUTOMATIC_GROUP_ADMITTED_AFTER_60000");assert.equal(second.view.phase,"ready","AUTOMATIC_SECOND_B_COMPLETED_READY");assert.equal(counts().source-before.source,2,"AUTOMATIC_SECOND_B_SOURCE_EXACT");assert.equal(counts().completion-before.completion,2,"AUTOMATIC_SECOND_B_COMPLETION_EXACT");const groups=record.accountEntries.events.filter(x=>x.label==="group");assert(groups[1].clock-groups[0].clock>=60000,"ACTUAL_AUTOMATIC_START_CADENCE_60000");await projectAccountDom(page,record,second,"cadence-second-B");const after=record.http.length;await newSameKey();assert.equal(record.http.length,after,"UTXO_SAME_KEY_REVISION_ZERO_AUTOMATIC_GET");assert((await currentView()).canReassess,"UTXO_SAME_KEY_REVISION_ACTIONABLE");await zero("AUTOMATIC_ONLY");
     }else throw Error("ACCOUNT_CASE_NOT_IMPLEMENTED "+name);
     const sourceEvents=record.accountEntries.events.filter(x=>x.label==="source"),stages=record.accountEntries.events.filter(x=>x.label==="stage");
     record.accountBudgets=stages.map(stage=>{const sources=sourceEvents.filter(x=>x.token===stage.token);assert(sources.length<=2,"ACTUAL_NON_OPERATION_MAX_TWO_SOURCE_INVOCATIONS");return{...stage,sourceInvocations:sources.length};});
     record.accountFinal={view:name.endsWith("dispose")?null:await currentView(),counts:counts(),getRequests:record.http.filter(x=>x.method==="GET").length,runtime:await page.evaluate(()=>({providerGets:window.synthetic.providerGets,providerAborts:window.synthetic.providerAborts,providerEvents:window.synthetic.providerEvents,enableCalls:window.synthetic.enableCalls,walletReads:window.synthetic.walletReads}))};
     if(name==="account-instrument"){await page.screenshot({path:path.join(output,"connected-360.png"),fullPage:true});await page.setViewportSize({width:1440,height:1000});await page.screenshot({path:path.join(output,"connected-1440.png"),fullPage:true});}
     if(record.calibration)calibrations[record.calibration.kind]=record.calibration;
     record.passed=true;console.log("PASS actual /pool "+name);continue;
    }
    await page.getByRole("button",{name:"Connect wallet",exact:true}).waitFor();assert.equal(await page.evaluate(()=>window.synthetic.enableCalls),0,"NO_AUTO_ENABLE");assert.equal(await page.evaluate(()=>window.synthetic.control),"beacon","TRIPWIRE_RESPONDS");assert.deepEqual(await page.evaluate(()=>window.synthetic.controls),['unexpected-fetch','xhr','socket','events','beacon','signData','wallet-submit','persist-prompt','analytics'],'ALL_TRIPWIRES_RESPOND');
    // The always-visible mobile boilerplate was removed from the page; public-copy requires its absence.
    if(pageOrigin===origin)assert.equal(await page.locator('a[href^="web+cardano:"]').count(),0,"LOCAL_ORIGIN_NO_HOP");
    else{assert.equal(await page.locator('a[href^="web+cardano:"]').count(),0,"PROVIDER_PRESENT_NO_ORIGIN_HOP");}
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),"NO_360PX_OVERFLOW");
    // The page-side probes respond: a planted 400 px element and a planted unbroken 120-character text node in a 100 px block, then all three clear.
    record.layoutSelfTest=await page.evaluate(()=>{const d=document.getElementById("delegate"),probe=window.synthetic.probe,n=x=>({page:x.page,elements:x.elements.length,texts:x.texts.length});
     const wide=document.createElement("div");wide.style.width="400px";wide.style.height="1px";d.appendChild(wide);const withWide=n(probe());wide.remove();
     const box=document.createElement("div");box.style.width="100px";box.style.whiteSpace="nowrap";box.style.wordBreak="normal";box.style.overflowWrap="normal";box.appendChild(document.createTextNode("x".repeat(120)));d.appendChild(box);const withText=n(probe());box.remove();
     return{withWide,withText,clean:n(probe())};});
    assert(record.layoutSelfTest.withWide.elements>0&&record.layoutSelfTest.withText.texts>0&&!record.layoutSelfTest.clean.page&&record.layoutSelfTest.clean.elements===0&&record.layoutSelfTest.clean.texts===0,"LAYOUT_PROBES_RESPOND");
    // public-copy: the page metadata, the panel eyebrow, which removed staging or boilerplate phrases the visible page text still carries (text nodes outside
    // script, style, template and noscript, lower-cased, whitespace collapsed) and every aria-describedby value. Recorded here, before connecting.
    const pageCopy=()=>page.evaluate(stale=>{const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT,{acceptNode:n=>n.parentElement&&n.parentElement.closest("script,style,template,noscript")?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});
     let text="";for(let n=w.nextNode();n;n=w.nextNode())text+=n.data+" ";text=text.toLowerCase().replace(/\s+/g," ");const meta=s=>document.querySelector(s)?.getAttribute("content")??null;
     return{title:document.title,description:meta('meta[name="description"]'),ogTitle:meta('meta[property="og:title"]'),ogDescription:meta('meta[property="og:description"]'),eyebrow:document.querySelector("#delegate .eyebrow")?.textContent??null,
      found:stale.filter(s=>text.includes(s)),describedBy:[...document.querySelectorAll("[aria-describedby]")].map(e=>e.getAttribute("aria-describedby"))};},fixture.publicCopy.stale);
    if(name==="public-copy")record.publicCopy={pool:await pageCopy()};
    if(name==="no-wallet"){await page.getByRole("button",{name:"Connect wallet",exact:true}).click();assert.equal(await page.getByRole("dialog",{name:"Choose a wallet",exact:true}).locator("[data-wallet-id]").count(),0);assert.equal(record.posts.length,0);record.passed=true;console.log("PASS actual /pool "+name);continue;}
    await pickWallet(page,name==="registered");
    if(name.startsWith("stake-")){
     await page.waitForFunction(()=>["ready","already-EASY1","refused","unavailable"].includes(window.synthetic.renderedPhase()),{},{timeout:20000});
     const v=await currentView();record.stakeSummary=v;
     assert.equal(v.stakeAddress,account,"SELECTED_STAKE_ADDRESS_CURRENT_BINDING");
     const summary=page.getByRole("region",{name:"Connected stake account",exact:true});assert.equal(await summary.count(),1,"CONNECTED_SUMMARY_ONCE");
     assert.equal(await summary.locator('[data-stake-address]').textContent(),account,"SELECTED_STAKE_ADDRESS_VISIBLE");
     const expected=name==="stake-zero"?"0 ADA":name==="stake-large"?"9,007,199,254.740993 ADA":["stake-null","stake-malformed","stake-unavailable"].includes(name)?"Not available":"100 ADA";
     assert.equal(await summary.locator('[data-stake-balance]').textContent(),expected,"STAKE_BALANCE_EXACT_NO_REWARD_SUM");
     assert.equal(await summary.getByText("Stake balance",{exact:true}).count(),1,"ONE_LABELLED_STAKE_BALANCE");
     const text=await summary.innerText();assert(!/ROS|personal rewards|withdrawable/i.test(text),"NO_PERSONAL_REWARDS_OR_ROS");assert(!text.includes(otherPool),"OTHER_POOL_UNNAMED");
     const action=page.getByRole("button",{name:"Delegate to EASY1",exact:true});
     if(name==="stake-easy1"){assert.equal(await action.count(),0,"EASY1_NO_DELEGATE");assert(await page.getByText("Thank you for staking with EASY1.",{exact:true}).isVisible(),"EASY1_CORROBORATED_THANKS");}
     else {assert(await action.isVisible(),"CURRENT_ACCOUNT_DELEGATE_AVAILABLE");if(name==="stake-other")assert(await page.getByText("Stake with EASY1 and support Giovanni’s work.",{exact:true}).isVisible(),"OTHER_POOL_INVITATION_POSITIVE");if(name!=="stake-unavailable"&&name!=="stake-other")assert((await page.locator("#delegate").innerText()).includes("missing out on staking rewards"),"UNDELEGATED_REWARDS_COPY");}
     if(name==="stake-unavailable"){assert.equal(await statusLine(),"Not available","QUIET_STATUS_EXACT");assert.equal(v.failureReason,"source:TRANSPORT","QUIET_ACTUAL_SOURCE_REASON");}
     const copy=summary.getByRole("button",{name:"Copy stake address",exact:true});await copy.click();assert.deepEqual(await page.evaluate(()=>window.synthetic.copies),[account],"COPY_CURRENT_SELECTED_IDENTITY");
     await page.evaluate(()=>window.synthetic.copyFails=true);await copy.click();assert.equal(await summary.locator('[data-stake-address]').textContent(),account,"COPY_FAILURE_SELECTABLE_ADDRESS");assert((await summary.innerText()).includes("Could not copy"),"COPY_FAILURE_TRUTHFUL_FEEDBACK");
     assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0,"SUMMARY_ZERO_SIGN");assert.equal(record.posts.length,0,"SUMMARY_ZERO_POST");record.passed=true;console.log("PASS actual /pool "+name);continue;
    }
    if(fixture.connectRefusals[name]){
     // Exact per-case copy: wait until the connect settles (rendered phase refused, already-EASY1 or ready), a fixed settle, then the text before the reason.
     const expect=fixture.connectRefusals[name];await page.waitForFunction(()=>["refused","already-EASY1","ready","unavailable"].includes(window.synthetic.renderedPhase()),{},{timeout:20000,polling:100});await page.waitForTimeout(500);
     const text=await statusLine(),v=await currentView();record.refusal={text,phase:v.phase,failureReason:v.failureReason};assert.equal(text,expect.text,"REFUSAL_COPY");if(expect.reason!==null)assert.equal(v.failureReason,expect.reason,"REFUSAL_REASON");
     if(name==="already-EASY1"){assert(await page.getByText("Thank you for staking with EASY1.",{exact:true}).isVisible(),"ALREADY_EASY1_THANK_YOU");assert.equal(await page.getByRole("button",{name:"Delegate to EASY1",exact:true}).count(),0,"ALREADY_EASY1_NO_DELEGATE");}
     if(name==="missing-configuration"){const get=record.http.length;await page.evaluate(stake=>{window.synthetic.rewards=["e1"+stake];dispatchEvent(new Event("focus"));},chain.stakeKeyHash);await page.waitForTimeout(300);const changed=await currentView();assert.equal(changed.failureReason,"source:CONFIGURATION","CONFIGURATION_REVISION_STAYS_SPECIFIC");assert.equal(changed.canReassess,false,"CONFIGURATION_REVISION_NO_QUIET_ACTION");assert.equal(record.http.length,get,"CONFIGURATION_REVISION_ZERO_PROVIDER_GET");}
     if(name==="pool-ineligible")assert.equal(await page.getByRole("button",{name:"Delegate to EASY1"}).count(),0,"NO_BUILD_WHEN_INELIGIBLE");
     assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0);assert.equal(record.posts.length,0);record.passed=true;console.log("PASS actual /pool "+name);continue;
    }
    await page.getByRole("button",{name:"Delegate to EASY1"}).waitFor({timeout:15000});
    assert.equal(await page.locator('a[href^="web+cardano:"]').count(),0,'NO_CONNECTED_ORIGIN_HOP');
    if(name==="storage-unavailable"||name==="locks-unavailable"){
     await page.getByRole("button",{name:"Delegate to EASY1"}).click();await page.waitForFunction(()=>/coordination/.test(document.querySelector('#delegate [role="status"]').textContent));assert.equal(record.posts.length,0);assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0,'CAPABILITY_REFUSAL_NO_SIGN');record.passed=true;console.log("PASS actual /pool "+name);continue;
    }
    if(name==="insufficient-funds"){
     await page.getByRole("button",{name:"Delegate to EASY1"}).click();await page.waitForFunction(()=>/^Delegation stopped before sending/.test(document.querySelector('#delegate [role="status"]')?.textContent||""),{},{timeout:15000});
     assert.equal(await page.getByRole("button",{name:"Confirm in wallet"}).count(),0,"NO_REVIEW_WITHOUT_FUNDS");await stopCopy();assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0,"INSUFFICIENT_FUNDS_NO_SIGN");assert.equal(record.posts.length,0);record.passed=true;console.log("PASS actual /pool "+name);continue;
    }
    assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0,"NO_SIGN_BEFORE_REVIEW");record.reviewBeforeDom=await page.evaluate(accountDomSnapshot);await page.getByRole("button",{name:"Delegate to EASY1"}).click();await page.getByRole("button",{name:"Confirm in wallet"}).waitFor();
    assert(await page.getByText("Exact fee: "+(BigInt(golden.fee)/1000000n)+"."+(BigInt(golden.fee)%1000000n).toString().padStart(6,"0")+" ADA",{exact:true}).isVisible(),"EXACT_FEE_VISIBLE");
    await noInvitation(page,"REVIEW",record,record.reviewBeforeDom);assert(await page.getByText("Separate registration deposit:",{exact:false}).isVisible());assert(await page.getByText("Review expires:",{exact:false}).isVisible());assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0);
    // dismiss-focus-keep: whether the open review is exposed as a region named "Delegation review" (asserted in its branch).
    if(name==="dismiss-focus-keep")record.reviewRegion=await page.getByRole("region",{name:"Delegation review",exact:true}).count();
    if(name==="public-copy"){
     // The recovery note is inside the open review and appears once in the panel; the homepage and the AdaWatch overview are then read the same way.
     // Every observation is recorded before any assertion, so a red case still shows each one.
     const pc=record.publicCopy,want=fixture.publicCopy;
     pc.review={inReview:await page.getByRole("region",{name:"Delegation review",exact:true}).getByText(want.recovery,{exact:true}).count(),inPanel:await page.locator("#delegate").getByText(want.recovery,{exact:true}).count(),signCalls:await page.evaluate(()=>window.synthetic.signCalls)};
     await page.goto(origin+"/");await page.locator("#pool").waitFor();pc.home=await pageCopy();
     await page.goto(origin+"/projects/adawatch");await page.locator("#project-title").waitFor();pc.overview=await pageCopy();
     assert(pc.pool.title===want.title&&pc.pool.description===want.description&&pc.pool.ogTitle===want.title&&pc.pool.ogDescription===want.description,"PUBLIC_METADATA");
     assert.deepEqual(pc.pool.found,[],"NO_STAGING_COPY_POOL");
     assert.equal(pc.pool.eyebrow,want.eyebrow,"PANEL_EYEBROW");
     assert(pc.pool.describedBy.length===0&&pc.home.describedBy.length===0&&pc.overview.describedBy.length===0,"NO_DESCRIBEDBY");
     assert(pc.review.inReview===1&&pc.review.inPanel===1,"RECOVERY_IN_REVIEW");
     assert.deepEqual(pc.home.found,[],"NO_STAGING_COPY_HOME");
     assert.deepEqual(pc.overview.found,[],"NO_STAGING_COPY_OVERVIEW");
     assert(pc.review.signCalls===0&&record.posts.length===0,"PUBLIC_COPY_NOTHING_SENT");
     record.passed=true;console.log("PASS actual /pool "+name);continue;
    }
    if(["cancel-review","disconnect-review","dispose-review"].includes(name)){
     if(name==="dispose-review")await page.goto(origin+"/");else await page.getByRole("button",{name:name==="cancel-review"?"Cancel here":"Disconnect wallet"}).click();
     await page.waitForTimeout(100);assert.equal(record.posts.length,0);assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0);
     if(name!=="dispose-review"){
      await page.waitForFunction(review=>document.querySelector('#delegate [role="status"]')?.textContent!==review,"Review the account, EASY1 target, exact fee, separate deposit and expiry before approving.",{timeout:5000,polling:50});await page.waitForTimeout(300);
      const text=await statusLine(),v=await currentView();record.cancel={text,phase:v.phase,failureReason:v.failureReason,disconnectedLine:await page.getByText(fixture.cancelCopies.disconnected,{exact:true}).count()};
      assert.equal(text,fixture.cancelCopies.idle,"CANCEL_IDLE_COPY");if(name==="cancel-review")assert.equal(v.failureReason,"stop:cancel-idle","CANCEL_REASON");else assert(await page.getByText(fixture.cancelCopies.disconnected,{exact:true}).isVisible(),"WALLET_DISCONNECTED_LINE");
     }
     record.passed=true;console.log("PASS actual /pool "+name);continue;
    }
    if(name==="cloned-approval"||name==="double-approval"){
     await page.evaluate(()=>{let fiber=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))[1];for(;fiber;fiber=fiber.return){let state=fiber.memoizedState;while(state){const c=state.memoizedState?.current;if(c?.getView&&c?.approve){window.testController=c;return;}state=state.next;}}throw Error('CONTROLLER_REF_NOT_FOUND');});
     if(name==="cloned-approval"){await page.evaluate(()=>window.testController.approve({...window.testController.getView().review}));await page.waitForTimeout(1000);assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0,"FORBIDDEN_CLONED_APPROVAL_SIGN");}
    }
    if(name==="two-tab-lock"){
     const second=await context.newPage();await second.goto(origin+"/pool");await pickWallet(second);await second.getByRole("button",{name:"Delegate to EASY1"}).click();await second.getByText("Another delegation operation is active",{exact:false}).waitFor();assert.equal(await second.evaluate(()=>window.synthetic.signCalls),0);record.lockQuery=await page.evaluate(()=>navigator.locks.query());assert.equal(record.lockQuery.held.length,1);await second.close();await page.bringToFront();
    }
    if(name.startsWith("presign-"))await page.evaluate(({baseTime,remaining})=>{window.synthetic.clockDeltaMs+=baseTime+(600-remaining)*1000-Date.now();},{baseTime,remaining:Number(name.slice(8))});
    if(name==="presign-179"){
     await page.getByRole("button",{name:"Confirm in wallet"}).click();await page.getByText("Delegation stopped before sending.",{exact:false}).waitFor();assert.equal(await page.evaluate(()=>window.synthetic.signCalls),0,"PRESIGN_179_NO_SIGN");assert.equal(record.posts.length,0);await stopCopy();record.passed=true;console.log("PASS actual /pool "+name);continue;
    }
    if(name==="double-approval")await page.evaluate(()=>{const c=window.testController,v=c.getView().review;c.approve(v);c.approve(v);});else await page.getByRole("button",{name:"Confirm in wallet"}).click();await page.waitForFunction(()=>window.synthetic.signCalls===1);await noInvitation(page,"SIGNING",record);
    if(["account-change","network-change","input-change","registration-change","parameters-change","eligibility-change","same-account-focus"].includes(name)){
     if(name==="account-change")await page.evaluate(()=>window.synthetic.address='01'+'ab'.repeat(28)+window.synthetic.address.slice(58));
     if(name==="network-change")await page.evaluate(()=>window.synthetic.network=0);
     if(name==="input-change")await page.evaluate(()=>window.synthetic.utxo=window.synthetic.utxo.replace('1a05f5e100','1a05f5e101'));
     if(name==="registration-change")s.routes.get('/accounts/'+account).registered=false;
     if(name==="parameters-change")s.routes.get('/epochs/664/parameters').min_fee_a=45;
     if(name==="eligibility-change")s.routes.set('/pools/retiring',[{pool_id:chain.poolId,epoch:666}]);
     if(name==="same-account-focus"){const other=await context.newPage();await other.goto(origin+'/');await other.bringToFront();await page.bringToFront();await page.waitForTimeout(150);await other.close();record.nativeFocus=true;}
     await page.evaluate(()=>window.synthetic.release());
    }
    if(name==="same-account-postreply-focus"){
     await page.waitForFunction(()=>window.synthetic.verifying);const other=await context.newPage();await other.goto(origin+'/');await other.bringToFront();await page.bringToFront();await other.close();record.nativePostReplyFocus=true;
    }
    if(["cancel-postreply","disconnect-postreply","dispose-postreply"].includes(name)){
     for(let i=0;i<150&&!record.afterReplyVeto;i++)await page.waitForTimeout(20);assert(record.afterReplyVeto,'AFTER_REPLY_VETO_REACHED');await page.waitForTimeout(200);assert.equal(record.posts.length,0,'AFTER_REPLY_ZERO_POST '+name);record.passed=true;console.log('PASS actual /pool '+name);continue;
    }
    if(name==="cancel-approval"){
     await page.getByRole("button",{name:"Cancel here"}).click();await page.evaluate(()=>window.synthetic.release());await page.waitForFunction(()=>window.synthetic.replyAt!==null);await page.waitForTimeout(300);assert.equal(record.posts.length,0,"CANCEL_APPROVAL_ZERO_POST");
     const text=await statusLine(),v=await currentView();record.cancel={text,phase:v.phase,failureReason:v.failureReason};assert.equal(text,fixture.cancelCopies.open,"CANCEL_OPEN_COPY");assert.equal(v.failureReason,"stop:cancel-open","CANCEL_REASON");
    }else if(["post-reply-deadline","post-reply-deadline-hidden"].includes(name)){
     await page.waitForFunction(()=>window.synthetic.replyAt!==null);const reply=await page.evaluate(()=>window.synthetic.replyAt);await page.waitForTimeout(32500);record.realPostReplyElapsedMs=await page.evaluate(reply=>performance.now()-reply,reply);assert(record.realPostReplyElapsedMs>30000,"REAL_TOTAL_REPLY_WINDOW");assert.equal(record.posts.length,0,"POST_REPLY_DEADLINE_ZERO_POST");await stopCopy();
    }else if(["account-change","network-change","input-change","registration-change","parameters-change","eligibility-change","partial-witness","foreign-witness","invalid-signature","storage-prepare-fail","storage-readback-fail","storage-final-loss","storage-final-replaced","presubmit-119","final-barrier-expiry","sign-declined"].includes(name)){
     await page.waitForFunction(()=>/Delegation stopped before sending|Submitted to Blockfrost|Submission outcome is unknown/.test(document.querySelector('#delegate [role="status"]')?.textContent||''),{},{timeout:15000});assert.equal(record.posts.length,0,"FORBIDDEN_POST_SIGN_VETO "+name);
     if(name==="final-barrier-expiry")record.barrier={stoppedAt:Date.now(),...await page.evaluate(()=>({pageNow:Date.now(),verifyJumps:window.synthetic.verifyJumps,verifyJumpMs:window.synthetic.verifyJumpMs}))};
     if(name==="sign-declined")assert.equal(await page.evaluate(()=>window.synthetic.signCalls),1,"ONE_DECLINED_SIGN");await stopCopy();
     if(name==="final-barrier-expiry"){
      // Recorded evidence, not pass/fail (r3 note (c)): verify jumps, the source margin (TTL minus the last /blocks/latest slot served before the stop) and the wall margin (TTL minus the page-clock slot at the stop).
      const b=record.barrier,ttl=Number(baseSlot)+600,tips=record.http.filter(x=>x.path==="/blocks/latest"&&x.at<=b.stoppedAt&&x.slot!==undefined);b.ttl=ttl;b.lastTipSlot=tips.length?tips[tips.length-1].slot:null;b.sourceMargin=b.lastTipSlot===null?null:ttl-b.lastTipSlot;
      b.wallSlot=Number(baseSlot)+Math.floor((b.pageNow-baseTime)/1000);b.wallMargin=ttl-b.wallSlot;b.TIP_MARGIN_HELD=b.sourceMargin!==null&&b.sourceMargin>=120;b.VERIFY_JUMPS=b.verifyJumps>=4;
      // beginAttempt precedes finalBarrier, so its veto keeps the golden intent at stage submitting (no clearing or rebuild exception on this path).
      b.stored=await page.evaluate(()=>localStorage.getItem("easy1staking:delegation-recovery"));const kept=b.stored===null?null:JSON.parse(b.stored);assert(kept!==null&&kept.txId===golden.txId&&kept.stage==="submitting","BARRIER_VETO_RETAINS_INTENT");
     }
    }else if(name.startsWith("submit-")||name==="cancel-transmission"||name==="storage-after-transmission"){
     await page.getByText("Submission outcome is unknown.",{exact:false}).waitFor({timeout:65000});assert.equal(record.posts.length,1,"ONE_POSSIBLE_TRANSMISSION");const text=await page.locator('#delegate').innerText();assert(text.includes(record.signatures[0].txId),"UNKNOWN_RETAINS_DERIVED_ID");assert(!text.includes('SYNTHETIC_PRIVATE_CANARY'),"REDACT_RAW_ERROR");await page.waitForTimeout(name==="submit-timeout"?1000:200);assert.equal(record.posts.length,1,"NO_AUTOMATIC_RETRY");assert.equal(await page.evaluate(()=>window.synthetic.submitDispatches),1,"ONE_POSSIBLE_DISPATCH");record.unknownRetained=true;
     {const v=await currentView();assert(v.reported!==true&&!record.layout.samples.some(x=>x.status===fixture.submitCopy.reported),"NOT_REPORTED");}
     if(name==="submit-bad-status"){
      // The automatic poll after an unknown outcome is running: no retry is offered while it runs.
      let v=await currentView();for(let i=0;i<30&&!v.statusRunning;i++){await page.waitForTimeout(100);v=await currentView();}record.pollView={statusRunning:v.statusRunning,canRetry:v.canRetry??null};
      assert(v.statusRunning&&await page.getByRole("button",{name:fixture.retryCopy.offer,exact:true}).count()===0,"NO_RETRY_OFFER_DURING_POLL");
     }
    }else if(fixture.statusPlans[name]){
     // Status cases: identical registered submission, then read-only status work. Each waits on a terminal state or a fixed real-time observation.
     const apology="Sorry, we couldn't confirm your delegation yet. Confirmation usually takes about 20 seconds but can take longer. Please check again here in a few minutes, or check later in your wallet.";
     const inconsistentText="We found this transaction but couldn't verify it consistently. Nothing was cleared. Check again later, or check it in your wallet or a chain explorer.";
     const otherPendingText="Another delegation from this browser is pending. Keep its transaction ID and check its status.";
     const changedText="This operation's saved status changed in another tab of this browser. Keep the transaction ID and check it in your wallet or a chain explorer.";
     const statusText=()=>page.evaluate(()=>document.querySelector('#delegate [role="status"]')?.textContent||""),stored=()=>page.evaluate(()=>localStorage.getItem("easy1staking:delegation-recovery"));
     const terminal="^Your delegation transaction was confirmed on chain|couldn't verify it consistently|saved status changed in another tab|^Sorry, we couldn't confirm";
     const waitTerminal=timeout=>page.waitForFunction(source=>new RegExp(source).test(document.querySelector('#delegate [role="status"]')?.textContent||""),terminal,{timeout,polling:100});
     const viewOf=()=>page.evaluate(()=>{let fiber=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))[1];for(;fiber;fiber=fiber.return){let state=fiber.memoizedState;while(state){const c=state.memoizedState?.current;if(c?.getView&&c?.approve)return JSON.parse(JSON.stringify(c.getView()));state=state.next;}}throw Error('CONTROLLER_REF_NOT_FOUND');});
     const until=async(fn,ms,label)=>{for(let i=0;i<ms/100&&!fn();i++)await new Promise(r=>setTimeout(r,100));assert(fn(),label);};
     const statusReads=after=>record.http.filter(x=>x.method==="GET"&&x.at>after&&(x.path==="/blocks/latest"||x.path.startsWith("/txs/"+golden.txId))).length;
     async function confirmedState(copy){
      await noInvitation(page,"CONFIRMED",record);assert.equal(await stored(),null,"CONFIRMED_RECORD_REMOVED");const text=await statusText();
      assert.match(text,/^Your delegation transaction was confirmed on chain in block \d+ \(\d+ confirmations?\)\.$/,"CONFIRMED_COPY");assert(text.includes("block "+st.inclusion.height+" "),"CONFIRMED_BLOCK");
      const region=await page.locator('[aria-label="Delegation confirmation"]').innerText();assert(region.includes(chain.stakeKeyHash),"CONFIRMATION_NAMES_CREDENTIAL_A");assert(region.includes(copy),"CONFIRMED_ACCOUNT_STATE");
      assert((await page.locator('#delegate').innerText()).includes(golden.txId),"CONFIRMED_KEEPS_ID");assert.equal(await page.getByText("A prior operation is unresolved",{exact:false}).count(),0,"CONFIRMED_NO_PRIOR_NOTICE");
      record.confirmedText=text;return region;
     }
     // The confirmed result keeps its copy and its own caption whatever the wallet/action phase now shows.
     async function kept(label){
      const n=await page.locator('[aria-label="Delegation confirmation"]').count(),region=n?await page.locator('[aria-label="Delegation confirmation"]').innerText():"",body=await page.locator('#delegate').innerText();
      record.protected=(record.protected||[]).concat([{label,status:await statusText(),region}]);
      assert(region.includes("Transaction ID — confirmed on chain")&&region.includes(golden.txId)&&(region.includes(record.confirmedText)||(await statusText())===record.confirmedText)&&!body.includes("outcome pending or unknown")&&!body.includes("submitted, confirmation pending"),label);
     }
     await page.waitForFunction(()=>window.synthetic.attemptClock!==undefined,{},{timeout:15000});
     record.statusAttempt=await page.evaluate(()=>({clock:window.synthetic.attemptClock,at:window.synthetic.attemptAt}));
     // attemptClock witnesses only the page's fetch call; the route handler records the POST asynchronously. Latch on that record (bounded) before reading it.
     // The latch only waits: postAt stays the route-recorded time and product budgets keep the page-side dispatch time (statusAttempt) as their origin.
     await until(()=>record.posts.length>0,10000,"POST_OBSERVED");const postAt=record.posts[0].at;
     const B=chain.addressHex.slice(58)==="cd".repeat(28)?"ce".repeat(28):"cd".repeat(28);
     if(name==="confirm-different-wallet"){
      await bindPublicController(page);await armPublicInput(page,"confirm-wallet-switch",B);
      await page.evaluate(b=>{window.synthetic.address=window.synthetic.address.slice(0,58)+b;},B);
      // A window focus event (browser test input) asks the wallet owner for a fresh observation of the switched account.
      await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
      const input=await publicInput(page,"confirm-wallet-switch",record);record.switchedCredential=input.observed.view.account;
      assert.equal(input.observed.view.stakeAddress,raw.stakeBech32(B),"CONNECTED_STAKE_ADDRESS_PROJECTION");
      await projectAccountDom(page,record,{...input.observed,beforeDom:input.beforeDom},"confirm-wallet-switch");
     }
     // Hide the document so the wallet owner's visible-only 30 s refresh is idle; any later wallet call would come from status work.
     if(!plan.visibleRefresh)await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"hidden"});});await page.waitForTimeout(1000);
     const walletAt=()=>page.evaluate(()=>({enableCalls:window.synthetic.enableCalls,signCalls:window.synthetic.signCalls,walletReads:window.synthetic.walletReads||0,throwing:window.synthetic.throwingWalletCalls}));
     const baseline=await walletAt();record.walletBaseline=baseline;assert.equal(baseline.signCalls,1);
     if(["confirm-after-poll","confirm-new-inclusion","confirm-index-lag","confirm-later-other-pool","confirm-different-wallet","status-disconnect"].includes(name)){
      await waitTerminal(80000);const region=await confirmedState(name==="confirm-later-other-pool"?"This stake account has since delegated to another pool.":"This stake account currently delegates to EASY1.");
      const found=st.trace.filter(x=>x.found!==undefined);record.lookups=found;
      if(name==="confirm-after-poll")assert.deepEqual(found.map(x=>x.found),[false,false,true],"TWO_404_TICKS_THEN_CONFIRMED");
      if(name==="confirm-new-inclusion"){assert.deepEqual(found.map(x=>x.found),[true,true],"PENDING_THEN_CONFIRMED");assert(!st.trace.some(x=>x.lookup===1&&x.path),"NEWER_THAN_T1_STOPS_BEFORE_BODY");}
      if(name==="confirm-index-lag"){assert.deepEqual(found.map(x=>x.found),[true,true,true],"LAG_PENDING_TWICE_THEN_CONFIRMED");assert.equal(st.cborReads,3,"CBOR_404_THEN_READ_TWICE");assert.equal(st.historyReads,2,"HISTORY_LAG_THEN_COMPLETE");}
      if(name==="confirm-different-wallet"){assert(!region.includes(B),"CONFIRMATION_NEVER_NAMES_CONNECTED_WALLET");assert((await viewOf()).account===B,"DIFFERENT_WALLET_CONNECTED");}
      if(name==="status-disconnect"){assert.equal((await viewOf()).walletId,null,"DISCONNECTED_DURING_CHECK");assert.equal(await page.getByRole("button",{name:"Disconnect wallet"}).count(),0);}
     }else if(name==="reported-ledger"){
      // W8: the first attempt's 400 in the narrow local form shows Blockfrost's report; the record, the bytes and the resend stay as for an unknown outcome.
      const rep=fixture.submitCopy.reported;for(const t0=Date.now();Date.now()-t0<20000&&![rep,apology].includes(await statusText());)await page.waitForTimeout(100);await page.waitForTimeout(1000);assert.equal(await statusText(),rep,"REPORTED_TEXT");
      let v=await viewOf();record.reported={view:{phase:v.phase,reported:v.reported,failureReason:v.failureReason,retryReason:v.retryReason}};
      assert(v.phase==="check-later"&&v.reported===true&&v.failureReason===null&&v.retryReason===null,"REPORTED_VIEW");
      const body=await page.locator('#delegate').innerText();assert(body.includes("Transaction ID — "+fixture.submitCopy.reportedCaption)&&body.includes(golden.txId)&&!body.includes("outcome pending or unknown"),"REPORTED_CAPTION");
      assert(!body.includes("SYNTHETIC_PRIVATE_CANARY"),"REDACT_RAW_ERROR");
      assert(v.canRetry===true&&await page.getByRole("button",{name:fixture.retryCopy.offer,exact:true}).count()===1&&await page.getByText(fixture.retryCopy.note,{exact:true}).count()===1,"RETRY_OFFERED_AFTER_REPORT");
      const R0=await stored();record.reported.R0=R0;assert(R0!==null&&JSON.parse(R0).txId===golden.txId&&JSON.parse(R0).stage==="unknown","REPORTED_RECORD_RETAINED_UNKNOWN");
      await page.waitForTimeout(3000);assert(statusReads(postAt)===0&&await statusText()===rep,"REPORTED_NO_STATUS_READS");
      assert(record.posts.length===1&&await page.evaluate(()=>window.synthetic.submitDispatches)===1,"NO_AUTOMATIC_RETRY");
      assert(await page.getByText(fixture.dismissalCopy.priorNotice,{exact:true}).count()===1&&await page.getByRole("button",{name:"Connect wallet",exact:true}).count()===0&&await page.getByRole("button",{name:"Delegate to EASY1"}).count()===0,"NEW_DELEGATION_BLOCKED");
      const at=Date.now();await page.getByRole("button",{name:"Check status"}).click({timeout:15000}).catch(()=>{});
      for(const t1=Date.now();Date.now()-t1<15000&&!record.http.some(x=>x.at>=at&&x.path==="/blocks/latest");)await page.waitForTimeout(100);
      for(const t2=Date.now();Date.now()-t2<30000&&(await viewOf()).statusRunning;)await page.waitForTimeout(100);await page.waitForTimeout(500);
      v=await viewOf();record.statusReason=v.statusReason;assert.equal(v.statusReason,"not-found:NOT_FOUND","REPORTED_STATUS_REASON");
      assert(await statusText()===rep&&v.reported===true&&v.phase==="check-later","REPORTED_AFTER_CHECK");
      assert.equal(await stored(),R0,"RECORD_UNCHANGED");
      await page.getByRole("button",{name:"Disconnect wallet"}).click({timeout:5000}).catch(()=>{});
      for(const t3=Date.now();Date.now()-t3<5000&&await page.getByText("Wallet disconnected.",{exact:true}).count()===0;)await page.waitForTimeout(100);
      assert(await page.getByText("Wallet disconnected.",{exact:true}).count()===1&&await statusText()===rep&&await page.getByRole("button",{name:fixture.retryCopy.offer,exact:true}).count()===0,"REPORT_KEPT_ON_DISCONNECT");
     }else if(name==="reported-then-confirmed"){
      // Chain confirmation overrides the reported text.
      await waitTerminal(80000).catch(()=>{});await confirmedState("This stake account currently delegates to EASY1.");
      const views=await page.evaluate(()=>window.syntheticViews||[]).catch(()=>[]),rep=fixture.submitCopy.reported;record.reportedViews=views.map(x=>x.phase+": "+x.message.slice(0,40));
      const first=views.findIndex(x=>x.message===rep),confirmedAt=views.findIndex(x=>x.phase==="confirmed");assert(first>=0&&confirmedAt>first,"REPORTED_THEN_CONFIRMED");
     }else if(name==="reported-poll-budget"){
      // A running automatic poll whose budget ends keeps the reported text; the resend is then offered as after an unknown outcome.
      const rep=fixture.submitCopy.reported;for(const t0=Date.now();Date.now()-t0<20000&&!(st.lookups>=1&&(await viewOf()).statusRunning);)await page.waitForTimeout(100);
      let v=await viewOf();record.reported={during:{lookups:st.lookups,statusRunning:v.statusRunning,text:await statusText(),reported:v.reported}};
      assert(st.lookups>=1&&v.statusRunning&&await statusText()===rep&&v.reported===true,"REPORTED_DURING_POLL");
      assert.equal(await page.getByRole("button",{name:fixture.retryCopy.offer,exact:true}).count(),0,"NO_RETRY_OFFER_DURING_POLL");
      await page.evaluate(()=>{window.synthetic.clockDeltaMs+=181000;});
      for(const t1=Date.now();Date.now()-t1<15000&&(await viewOf()).statusRunning;)await page.waitForTimeout(100);await page.waitForTimeout(500);
      v=await viewOf();record.reported.after={statusRunning:v.statusRunning,phase:v.phase,text:await statusText(),reported:v.reported,canRetry:v.canRetry};
      assert(!v.statusRunning&&v.phase==="check-later"&&await statusText()===rep&&v.reported===true,"REPORTED_AFTER_POLL_BUDGET");
      assert(v.canRetry===true&&await page.getByRole("button",{name:fixture.retryCopy.offer,exact:true}).count()===1,"RETRY_OFFERED_AFTER_REPORT");
     }else if(name==="confirm-unknown-outcome"){
      await page.getByText("Submission outcome is unknown.",{exact:false}).waitFor({timeout:65000});let v=await viewOf();for(let i=0;i<20&&!v.statusRunning;i++){await page.waitForTimeout(100);v=await viewOf();}record.statusUntil=v.statusUntil;
      assert(v.statusRunning&&Number.isSafeInteger(v.statusUntil),"POLL_RUNNING_AFTER_UNKNOWN");const origin0=v.statusUntil-180000;
      assert(origin0<=record.statusAttempt.clock&&record.statusAttempt.clock-origin0<1000,"DEADLINE_MEASURED_FROM_DISPATCH");
      await waitTerminal(40000);await confirmedState("This stake account currently delegates to EASY1.");
     }else if(name==="confirm-timeout"){
      // Fixed real-time observation 185 s after dispatch; state is read without first waiting for any text.
      await page.waitForFunction(at=>performance.now()-at>=185000,record.statusAttempt.at,{timeout:200000,polling:250});
      const text=await statusText(),raw=await stored(),body=await page.locator('#delegate').innerText();record.observedAt185={text,raw};
      assert.equal(text,apology,"APOLOGY_AT_THREE_MINUTES");assert(raw&&JSON.parse(raw).txId===golden.txId,"RECORD_RETAINED_AT_TIMEOUT");assert(body.includes(golden.txId),"ID_SHOWN_AT_TIMEOUT");
      assert.equal(await page.getByRole("button",{name:"Check status"}).count(),1,"CHECK_STATUS_OFFERED");assert(st.trace.every(x=>x.found===false),"ONLY_404_TICKS");
      assert.equal(record.http.filter(x=>x.method==="GET"&&x.at>postAt+181000&&(x.path==="/blocks/latest"||x.path.startsWith("/txs/"))).length,0,"NO_READS_AFTER_BUDGET");
     }else if(["confirm-wrong-body","confirm-same-height-fork","confirm-unreconciled-account","confirm-later-fork","confirm-later-hash-reuse","confirm-tip-hash-reuse","confirm-t1-hash-reuse","confirm-later-tip-fork"].includes(name)){
      // Victims wait for either terminal state, then check retained storage before any expected text.
      await waitTerminal(60000);const raw=await stored();record.victimTerminal={text:await statusText(),raw};
      assert(raw!==null&&JSON.parse(raw).txId===golden.txId,{"confirm-wrong-body":"RECORD_RETAINED_ON_MISMATCH","confirm-same-height-fork":"RECORD_RETAINED_ON_INCOHERENCE","confirm-unreconciled-account":"RECORD_RETAINED_ON_ACCOUNT_MISMATCH","confirm-later-fork":"RECORD_RETAINED_ON_INCOHERENCE","confirm-later-hash-reuse":"RECORD_RETAINED_ON_INCOHERENCE","confirm-tip-hash-reuse":"RECORD_RETAINED_ON_INCOHERENCE","confirm-t1-hash-reuse":"RECORD_RETAINED_ON_INCOHERENCE","confirm-later-tip-fork":"RECORD_RETAINED_ON_INCOHERENCE"}[name]);
      assert.equal(await statusText(),inconsistentText,"INCONSISTENT_MESSAGE");record.statusReason=(await viewOf()).statusReason;assert.equal(record.statusReason,{"confirm-wrong-body":"inconsistent:BODY_ID","confirm-same-height-fork":"inconsistent:POINT_RELATION","confirm-unreconciled-account":"inconsistent:ACCOUNT","confirm-later-fork":"inconsistent:POINT_PAIR","confirm-later-hash-reuse":"inconsistent:POINT_PAIR","confirm-tip-hash-reuse":"inconsistent:POINT_RELATION","confirm-t1-hash-reuse":"inconsistent:POINT_RELATION","confirm-later-tip-fork":"inconsistent:POINT_RELATION"}[name],"INCONSISTENT_REASON_CODE");assert((await page.locator('#delegate').innerText()).includes(golden.txId),"INCONSISTENT_KEEPS_ID");
      const lookups=st.lookups;await page.waitForTimeout(11000);assert.equal(st.lookups,lookups,"INCONSISTENT_STOPS_POLL");
     }else if(name==="confirm-resumed-after-deadline"){
      // Either terminal-looking text, then a fixed settle; the apology is the first expected text asserted.
      await page.waitForFunction(()=>/^Sorry, we couldn't confirm|^Submitted to Blockfrost/.test(document.querySelector('#delegate [role="status"]')?.textContent||""),{},{timeout:15000,polling:100});await page.waitForTimeout(2000);
      const text=await statusText(),raw=await stored(),v=await viewOf(),pageNow=await page.evaluate(()=>Date.now());record.resumed={text,raw,pageNow,attemptClock:record.statusAttempt.clock,clockJump:record.clockJump,statusRunning:v.statusRunning,phase:v.phase};
      assert(pageNow-record.statusAttempt.clock>180000,"PAGE_CLOCK_PAST_BUDGET");
      assert.equal(text,apology,"APOLOGY_AFTER_RESUME");assert(raw&&JSON.parse(raw).txId===golden.txId,"RECORD_RETAINED_AFTER_RESUME");assert((await page.locator('#delegate').innerText()).includes(golden.txId),"ID_SHOWN_AFTER_RESUME");
      assert.equal(await page.getByRole("button",{name:"Check status"}).count(),1,"CHECK_STATUS_AFTER_RESUME");assert.equal(v.statusRunning,false,"NO_POLL_AFTER_RESUME");
      assert.equal(record.http.filter(x=>x.method==="GET"&&x.at>postAt&&(x.path.startsWith("/txs/")||x.path.startsWith("/blocks/")||x.path.startsWith("/accounts/"))).length,0,"ZERO_STATUS_READS_AFTER_RESUME");
      assert.deepEqual(await walletAt(),record.walletAtPost,"ZERO_WALLET_EFFECTS_AFTER_POST");
      assert.equal(await page.getByRole("button",{name:fixture.dismissalCopy.offer}).count(),0,"NO_DISMISS_OFFER");
      assert.equal(await page.getByRole("button",{name:fixture.retryCopy.offer,exact:true}).count(),0,"NO_RETRY_AFTER_SUBMITTED");
     }else if(name==="confirm-then-disconnect"){
      await waitTerminal(60000);await confirmedState("This stake account currently delegates to EASY1.");record.statusCutoff=Date.now();assert.deepEqual(await walletAt(),baseline,"STATUS_ZERO_WALLET_CALLS");
      await page.getByRole("button",{name:"Disconnect wallet"}).click();await page.waitForTimeout(300);
      await kept("CONFIRMED_LABEL_KEPT");assert.equal((await viewOf()).walletId,null,"DISCONNECTED_AFTER_CONFIRMATION");
      // An idle Disconnect keeps the confirmation and its status line, adds the disconnected line and shows no cancellation copy.
      record.afterDisconnect={status:await statusText(),line:await page.getByText(fixture.cancelCopies.disconnected,{exact:true}).count()};assert.equal(record.afterDisconnect.status,record.confirmedText,"DISCONNECT_KEEPS_STATUS");
      assert(await page.getByText(fixture.cancelCopies.disconnected,{exact:true}).isVisible(),"WALLET_DISCONNECTED_LINE");assert(!(await page.locator('#delegate').innerText()).includes("Cancelled here"),"NO_CANCELLED_COPY");
      await pickWallet(page);
      await page.waitForFunction(()=>/already delegates|could not be verified|eligibility checked/.test(document.querySelector('#delegate [role="status"]')?.textContent||""),{},{timeout:20000,polling:100});
      await kept("CONFIRMED_LABEL_KEPT_AFTER_CONNECT");assert.equal(await page.getByText(fixture.cancelCopies.disconnected,{exact:true}).count(),0,"LINE_CLEARED_ON_CONNECT");
     }else if(name==="confirm-then-refresh-failure"){
      await waitTerminal(60000);await confirmedState("This stake account currently delegates to EASY1.");record.statusCutoff=Date.now();assert.deepEqual(await walletAt(),baseline,"STATUS_ZERO_WALLET_CALLS");
      // The page becomes visible again; the wallet owner's refresh read throws.
      await page.evaluate(()=>{window.synthetic.failReads=true;Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"visible"});document.dispatchEvent(new Event("visibilitychange"));});
      await page.waitForFunction(()=>/wallet changed or became unavailable/.test(document.querySelector('#delegate [role="status"]')?.textContent||""),{},{timeout:15000,polling:100});
      record.refreshFailure=await walletAt();assert.equal(record.refreshFailure.enableCalls,baseline.enableCalls+1,"VISIBLE_REFRESH_RAN");assert.equal((await viewOf()).walletId,"synthetic","WALLET_STILL_SELECTED");
      await kept("CONFIRMED_LABEL_KEPT");
     }else if(name==="confirm-then-unrelated-storage"){
      // After the confirmation another tab sets and removes an unrelated key: no storage branch applies, so the confirmed result and its status line stay.
      await waitTerminal(60000);await confirmedState("This stake account currently delegates to EASY1.");const before=await statusText();
      const second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
      await second.evaluate(()=>{localStorage.setItem("easy1staking:unrelated-test-key","1");localStorage.removeItem("easy1staking:unrelated-test-key");});await second.close();
      await page.waitForTimeout(1000);const v=await viewOf();record.unrelatedStorage={before,phase:v.phase,text:await statusText(),confirmation:v.confirmation};
      assert(v.phase==="confirmed"&&v.confirmation!==null&&record.unrelatedStorage.text===before&&before!==changedText,"UNRELATED_STORAGE_KEEPS_RESULT");
     }else if(name==="status-same-id-storage"){
      // During the automatic poll another tab moves this page's own record forward (submitted to unknown, same keys in the same order): no other-pending guidance.
      await until(()=>st.lookups>=1,15000,"FIRST_TICK");const raw=await stored(),forward=JSON.stringify({...JSON.parse(raw),stage:"unknown"});
      const second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
      await second.evaluate(r=>navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},async()=>{localStorage.setItem("easy1staking:delegation-recovery",r);}),forward);await second.close();
      await page.waitForTimeout(1000);const v=await viewOf();record.sameIdStorage={raw,forward,stored:await stored(),phase:v.phase,text:await statusText(),txId:v.txId,recovery:v.recovery.status};
      assert.equal(record.sameIdStorage.stored,forward,"SAME_ID_RECORD_WRITTEN");
      assert(v.phase!=="other-pending"&&record.sameIdStorage.text!==otherPendingText&&v.txId===golden.txId&&v.recovery.status==="pending","SAME_ID_NO_OTHER_PENDING");
     }else if(name==="confirm-then-review-other-tab"){
      await waitTerminal(60000);await confirmedState("This stake account has since delegated to another pool.");record.statusCutoff=Date.now();assert.deepEqual(await walletAt(),baseline,"STATUS_ZERO_WALLET_CALLS");
      // A fixed construction tip for the separately reviewed second body: the page clock moves to it and the tip is held there until the review shows.
      const B=fixture.secondOperation,X=BigInt(B.constructionSlot);st.pinned={slot:Number(X),epoch:664,hash:id(Number(X)),height:Number(X-100000000n),time:(baseTime+Number(X-baseSlot)*1000)/1000};
      await page.evaluate(target=>{window.synthetic.clockDeltaMs+=target-Date.now();},baseTime+Number(X-baseSlot)*1000+1000);
      await pickWallet(page);
      await page.waitForFunction(()=>/eligibility checked/.test(document.querySelector('#delegate [role="status"]')?.textContent||""),{},{timeout:20000,polling:100});
      await kept("CONFIRMED_LABEL_KEPT_AFTER_CONNECT");
      await page.getByRole("button",{name:"Delegate to EASY1"}).click();await page.getByRole("button",{name:"Confirm in wallet"}).waitFor({timeout:20000});
      await kept("CONFIRMED_LABEL_KEPT_AFTER_REVIEW");st.pinned=null;
      // This tab's own review is open and holds the origin lock for its operation, so another tab writes its pending record directly.
      // The review stays: other-pending guidance applies only while no operation runs.
      const reviewText=await statusText(),second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
      await second.evaluate(r=>{localStorage.setItem("easy1staking:delegation-recovery",r);},JSON.stringify(fixture.otherTabRecord));await second.close();
      await page.waitForTimeout(1000);const v=await viewOf();record.reviewOtherTab={reviewText,phase:v.phase,text:await statusText(),approve:await page.getByRole("button",{name:"Confirm in wallet"}).count()};
      assert(v.phase==="review"&&record.reviewOtherTab.text===reviewText&&record.reviewOtherTab.approve===1,"NO_OTHER_PENDING_DURING_REVIEW");
      // Cancel here sends nothing. After the confirmation cutoff the only wallet calls are the deliberate reconnect and build: no signature.
      await page.getByRole("button",{name:"Cancel here"}).click();await page.getByText(fixture.cancelCopies.idle,{exact:true}).waitFor({timeout:15000}).catch(()=>{});
      const w=await walletAt();record.reviewOtherTab.cancelled={text:await statusText(),posts:record.posts.length,wallet:w};
      assert(record.reviewOtherTab.cancelled.text===fixture.cancelCopies.idle&&record.posts.length===1,"REVIEW_CANCELLED");
      assert(w.signCalls===baseline.signCalls&&w.enableCalls>baseline.enableCalls&&w.throwing===baseline.throwing,"REVIEW_WALLET_CALLS_OBSERVED");
     }else if(name==="confirm-then-other-tab-pending"||name==="confirm-then-other-tab-removed"){
      await waitTerminal(60000);await confirmedState("This stake account currently delegates to EASY1.");
      // A second same-origin tab writes a well-formed pending record for B under the origin lock (the step its own prepare would take); the first tab only observes.
      const other=fixture.otherTabRecord,raw=JSON.stringify(other),second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
      await second.evaluate(r=>navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},async()=>{localStorage.setItem("easy1staking:delegation-recovery",r);}),raw);
      record.otherTab={written:await second.evaluate(()=>localStorage.getItem("easy1staking:delegation-recovery"))};if(name!=="confirm-then-other-tab-removed")await second.close();assert.equal(record.otherTab.written,raw,"OTHER_TAB_RECORD_WRITTEN");
      // A fixed settle; the active ID is asserted before any expected text.
      await page.waitForTimeout(1000);const v=await viewOf(),codes=await page.locator('#delegate code').allInnerTexts(),body=await page.locator('#delegate').innerText();
      record.otherTab.view={txId:v.txId,phase:v.phase,message:v.message,confirmation:v.confirmation,canCheckStatus:v.canCheckStatus,recovery:v.recovery.status,codes};
      assert(v.txId===other.txId&&codes.includes(other.txId),"ACTIVE_ID_SHOWN");
      assert.equal(await statusText(),otherPendingText,"OTHER_PENDING_MESSAGE");
      assert(v.confirmation===null&&await page.locator('[aria-label="Delegation confirmation"]').count()===0&&!body.includes("confirmed on chain")&&!body.includes(record.confirmedText)&&!body.includes(golden.txId),"PRIOR_CONFIRMATION_HIDDEN");
      assert(body.includes("Transaction ID — outcome pending or unknown")&&!body.includes("submitted, confirmation pending"),"PENDING_CAPTION");
      assert(v.canCheckStatus&&v.recovery.status==="pending"&&await page.getByRole("button",{name:"Check status"}).count()===1,"CHECK_STATUS_OFFERED");
      if(name==="confirm-then-other-tab-removed"){
       // The second tab then removes B's record under the origin lock; a fixed 1000 ms settle, then the active ID before any expected text.
       const removedAt=Date.now();
       await second.evaluate(()=>navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},async()=>{localStorage.removeItem("easy1staking:delegation-recovery");}));record.otherTab.removedByTab=await second.evaluate(()=>localStorage.getItem("easy1staking:delegation-recovery"));await second.close();await page.waitForTimeout(1000);
       const w=await viewOf(),wc=await page.locator('#delegate code').allInnerTexts(),wb=await page.locator('#delegate').innerText();
       record.otherTab.removed={txId:w.txId,phase:w.phase,message:w.message,confirmation:w.confirmation,canCheckStatus:w.canCheckStatus,recovery:w.recovery.status,codes:wc};
       assert(w.txId===other.txId&&wc.includes(other.txId),"ACTIVE_ID_KEPT");
       assert.equal(await statusText(),changedText,"CHANGED_MESSAGE");
       assert(w.confirmation===null&&await page.locator('[aria-label="Delegation confirmation"]').count()===0&&!wb.includes(golden.txId)&&!wb.includes(record.confirmedText),"A_NOT_RESTORED");
       assert(!w.canCheckStatus&&await page.getByRole("button",{name:"Check status"}).count()===0,"NO_CHECK_STATUS");
       assert.equal(await stored(),null,"NOTHING_HEALED");
       record.otherTab.removedReads=record.http.filter(x=>x.at>=removedAt&&x.path.startsWith("/txs/")).map(x=>x.path);assert.deepEqual(record.otherTab.removedReads,[],"ZERO_STATUS_READS_AFTER_REMOVAL");
       assert.deepEqual(await walletAt(),baseline,"ZERO_WALLET_CALLS_SINCE_BASELINE");
      }else{
      // Check status applies to B: one bounded check reads B's transaction (404 here), never A's.
      const clickAt=Date.now();await page.getByRole("button",{name:"Check status"}).click();await page.getByText(apology,{exact:true}).waitFor({timeout:35000});
      const reads=record.http.filter(x=>x.at>=clickAt&&x.method==="GET"&&x.path.startsWith("/txs/"));record.otherTab.checkReads=reads.map(x=>x.path+" "+x.status);
      assert(reads.length===1&&reads[0].path==="/txs/"+other.txId&&reads[0].status===404,"CHECK_STATUS_APPLIES_TO_ACTIVE_ID");
      assert.equal(await stored(),raw,"OTHER_RECORD_RETAINED");const after=await viewOf();assert(after.txId===other.txId&&after.confirmation===null,"ACTIVE_ID_AFTER_CHECK");
      }
     }else if(name==="confirm-then-second-operation"){
      await waitTerminal(60000);await confirmedState("This stake account has since delegated to another pool.");record.statusCutoff=Date.now();assert.deepEqual(await walletAt(),baseline,"STATUS_ZERO_WALLET_CALLS");
      // A fixed construction tip for the separately reviewed second body: the page clock moves to it and the tip is held there until the review shows.
      const B=fixture.secondOperation,X=BigInt(B.constructionSlot);st.pinned={slot:Number(X),epoch:664,hash:id(Number(X)),height:Number(X-100000000n),time:(baseTime+Number(X-baseSlot)*1000)/1000};
      await page.evaluate(target=>{window.synthetic.clockDeltaMs+=target-Date.now();},baseTime+Number(X-baseSlot)*1000+1000);
      await pickWallet(page);
      await page.waitForFunction(()=>/eligibility checked/.test(document.querySelector('#delegate [role="status"]')?.textContent||""),{},{timeout:20000,polling:100});
      await kept("CONFIRMED_LABEL_KEPT_AFTER_CONNECT");
      await page.getByRole("button",{name:"Delegate to EASY1"}).click();await page.getByRole("button",{name:"Confirm in wallet"}).waitFor({timeout:20000});
      await kept("CONFIRMED_LABEL_KEPT_AFTER_REVIEW");st.pinned=null;
      await page.getByRole("button",{name:"Confirm in wallet"}).click();await page.getByText("Submitted to Blockfrost.",{exact:false}).waitFor({timeout:30000});await page.waitForTimeout(1500);
      const v=await viewOf(),codes=await page.locator('#delegate code').allInnerTexts(),body=await page.locator('#delegate').innerText(),raw=await stored();
      record.secondOperation={txId:v.txId,phase:v.phase,confirmation:v.confirmation,codes,raw,constructionTips:record.http.filter(x=>x.path==="/blocks/latest"&&x.slot===Number(X)).length};
      assert(v.txId===B.txId&&codes.includes(B.txId),"ACTIVE_ID_SHOWN");
      assert(v.confirmation===null&&await page.locator('[aria-label="Delegation confirmation"]').count()===0&&!body.includes("confirmed on chain")&&!body.includes(record.confirmedText)&&!body.includes(golden.txId),"NO_INHERITED_CONFIRMATION");
      assert(body.includes("Transaction ID — submitted, confirmation pending")&&!body.includes("outcome pending or unknown"),"OWN_CAPTION");
      await until(()=>record.posts.length>1,10000,"POST_OBSERVED");
      assert(record.signatures.length===2&&record.signatures[1].txId===B.txId&&record.posts.length===2&&record.posts[1].hex===record.signatures[1].signedHex&&record.posts[1].txId!==record.posts[0].txId,"SECOND_EXACT_REVIEWED_POST");
      assert(raw&&JSON.parse(raw).txId===B.txId&&JSON.parse(raw).stage==="submitted"&&JSON.parse(raw).invalidHereafterSlot===B.ttl,"SECOND_RECORD");
      assert.equal(await page.evaluate(()=>window.synthetic.submitDispatches),2,"TWO_DISPATCHES");
     }else if(name==="status-visible-refresh"){
      await waitTerminal(60000);await confirmedState("This stake account currently delegates to EASY1.");record.statusCutoff=Date.now();
      // Counted from the POST: the refresh may land before the settle-window baseline.
      const atPost=record.walletAtPost,w=await walletAt(),ticks=await page.evaluate(()=>window.synthetic.intervalTicks||0),acquisitions=w.enableCalls-atPost.enableCalls;
      record.visibleRefresh={atPost,baseline,after:w,refresh:st.refresh,intervalTicks:ticks,acquisitions,visibility:await page.evaluate(()=>document.visibilityState),lookups:st.trace.filter(x=>x.found!==undefined)};
      assert.equal(record.visibleRefresh.visibility,"visible","VISIBLE_PAGE");assert(st.refresh&&st.refresh.after.enableCalls>st.refresh.before.enableCalls&&st.refresh.before.visibility==="visible","REFRESH_DURING_CHECK");
      assert.deepEqual(record.visibleRefresh.lookups.map(x=>x.found),[false,true],"POLL_CONTINUES_TO_CONFIRMATION");
      // Status work never calls the wallet: every enable is a visible refresh (the runner's focus or an instrumented 30 s tick), each with its seven reads.
      assert.equal(w.signCalls,atPost.signCalls,"STATUS_ZERO_SIGN");assert(acquisitions>=1&&acquisitions<=1+ticks,"ENABLE_ONLY_FROM_REFRESH");assert.equal(w.walletReads-atPost.walletReads,7*acquisitions,"WALLET_READS_ONLY_FROM_REFRESH");
     }else if(name==="status-cross-tab"){
      await until(()=>st.lookups>=1,15000,"FIRST_TICK");const second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
      await second.evaluate(()=>{window.held=navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},()=>new Promise(r=>{window.releaseHeld=r;}));});
      await second.waitForFunction(()=>typeof window.releaseHeld==="function",{},{timeout:15000});const holdStart=Date.now(),lookupsAtHold=st.lookups;await page.waitForTimeout(12000);
      record.busyWindow={holdStart,lookupsAtHold,lookupsAfter:st.lookups,reads:statusReads(holdStart+500)};assert.equal(record.busyWindow.reads,0,"BUSY_TICK_SKIPPED");assert.equal(st.lookups,lookupsAtHold,"BUSY_TICK_NO_LOOKUP");
      await second.evaluate(()=>{localStorage.removeItem("easy1staking:delegation-recovery");window.releaseHeld();});
      await page.getByText(changedText,{exact:true}).waitFor({timeout:15000});assert.equal(await statusText(),changedText,"CHANGED_IN_ANOTHER_TAB");
      assert((await page.locator('#delegate').innerText()).includes(golden.txId),"CHANGED_KEEPS_ID");assert.equal(await stored(),null,"NOTHING_HEALED");
      const v=await viewOf();assert.equal(v.recovery.status,"unknown","LOST_NOT_HEALED");assert.equal(v.canCheckStatus,false);assert.equal(await page.getByRole("button",{name:"Check status"}).count(),0);
      const lookups=st.lookups;await page.waitForTimeout(11000);assert.equal(st.lookups,lookups,"CHANGED_STOPS_POLL");await second.close();
     }else if(name==="status-dispose"){
      // The found lookup's outcome and the stored record are captured first, so a failed or timed-out detach proof (no answer served) is the
      // instrument failure FOUND_ANSWERED_AFTER_DETACH, reported before the URL wait and the product labels below can fail.
      await until(()=>st.foundDispose?.outcome,75000,"FOUND_ANSWERED_AFTER_DETACH");
      const fd=record.foundDispose=st.foundDispose;fd.atCase={at:Date.now(),raw:await stored(),foundServed:st.trace.filter(x=>x.found).length,withheld:fd.withheld,confirmReads:record.http.filter(x=>x.method==="GET"&&x.at>=fd.heldAt&&(x.path.startsWith("/txs/"+golden.txId+"/")||x.path.startsWith("/blocks/")&&x.path!=="/blocks/latest")).length};
      assert(fd.outcome==="detached"&&fd.detachedAt!==null&&fd.answeredAt!==null&&fd.detachedAt<=fd.answeredAt,"FOUND_ANSWERED_AFTER_DETACH");
      await page.waitForURL(origin+"/",{timeout:20000});await until(()=>st.navigatedAt,15000,"DISPOSED_DURING_CHECK");await page.waitForTimeout(12000);
      record.afterDispose={reads:statusReads(st.navigatedAt+1000),raw:await stored(),lateFulfil:st.lateFulfil??null};assert.equal(record.afterDispose.reads,0,"NO_STATUS_AFTER_DISPOSE");
      assert(record.afterDispose.raw&&JSON.parse(record.afterDispose.raw).stage==="submitted","DISPOSE_RETAINS_RECORD");
     }else if(name.startsWith("dismiss-")){
      // W7 manual dismissal. Each deliberate check waits for its first tip read and for the status work to end, then asserts the exact statusReason first.
      const R={expiredUnseen:"This transaction has expired and was not found on chain when checked. That does not prove it was never included. After you check its ID in your wallet or a chain explorer, you can dismiss this record.",
       spentById:"This transaction was not found, but one of its inputs is recorded as spent by this same transaction ID, so it may be on chain. Nothing was cleared. Check it in your wallet or a chain explorer.",
       seenUnverified:"An earlier chain-data response reported this transaction, but verification is still unresolved. Nothing was cleared. Check again later, or check it in your wallet or a chain explorer.",
       dismissed:"You dismissed this record after checking the transaction ID yourself. This page did not confirm it. Keep the ID; a new delegation needs a new review and your approval.",
       kept:"The record was kept in this browser. To dismiss it, check status again, or check the ID in your wallet or a chain explorer."};
      const copy=fixture.dismissalCopy,rowsPath=`/txs/${chain.fundingId}/utxos`,TTL=baseSlot+600n,slotTime=n=>baseTime+Number(n-baseSlot)*1000,i0=record.layout.samples.length;record.dismiss={checks:[]};
      const tipAt=n=>({slot:Number(n),epoch:664,hash:n===baseSlot?chain.tipHash:id(Number(n)),height:Number(n-100000000n),time:slotTime(n)/1000});
      const clockTo=target=>page.evaluate(t=>{window.synthetic.clockDeltaMs+=t-Date.now();},target);
      // Tips follow the page clock unless pinned; a pinned tip gets the page clock at its time + 1000 ms.
      const follow=n=>{st.pinned=null;return clockTo(slotTime(n));},pin=n=>{st.pinned=tipAt(n);return clockTo(slotTime(n)+1000);};
      const offerCount=()=>page.getByRole("button",{name:copy.offer}).count(),region=()=>page.locator(`[aria-label="${copy.region}"]`),dismissedRegion=()=>page.locator(`[aria-label="${copy.dismissedRegion}"]`);
      const reads=after=>record.http.filter(x=>x.at>after),rowsReads=after=>reads(after).filter(x=>x.method==="GET"&&x.path===rowsPath).length,lookupsAfter=after=>reads(after).filter(x=>x.method==="GET"&&x.path==="/txs/"+golden.txId).length;
      const retained=async label=>{const raw=await stored();assert(raw!==null&&JSON.parse(raw).txId===golden.txId,label);return raw;};
      const storageKeys=()=>page.evaluate(()=>({local:Object.keys(localStorage).sort(),session:Object.keys(sessionStorage).sort()}));
      const testController=()=>page.evaluate(()=>{let fiber=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))[1];for(;fiber;fiber=fiber.return){let state=fiber.memoizedState;while(state){const c=state.memoizedState?.current;if(c?.getView&&c?.approve){window.testController=c;return;}state=state.next;}}throw Error('CONTROLLER_REF_NOT_FOUND');});
      async function check(expected){
       await page.getByRole("button",{name:"Check status"}).waitFor({timeout:15000});const at=Date.now();await page.getByRole("button",{name:"Check status"}).click();
       await until(()=>record.http.some(x=>x.at>=at&&x.path==="/blocks/latest"),15000,"CHECK_STARTED");
       for(let i=0;i<300&&(await viewOf()).statusRunning;i++)await page.waitForTimeout(100);await page.waitForTimeout(500);
       const v=await viewOf();record.statusReason=v.statusReason;record.dismiss.checks.push({statusReason:v.statusReason,phase:v.phase,text:await statusText(),dismissal:v.dismissal});
       assert.equal(v.statusReason,expected,"DISMISS_STATUS_REASON");return at;
      }
      const open=async()=>{await page.getByRole("button",{name:copy.offer}).click();await region().waitFor({timeout:5000});assert(await page.getByRole("button",{name:"Check status",exact:true}).isVisible(),"DISMISSAL_STATUS_ACCESSIBLE");assert.equal(await page.locator("#delegate .btn-primary").count(),1,"DISMISSAL_SINGLE_PRIMARY");};
      const fill=value=>page.getByLabel(copy.attestationLabel,{exact:true}).fill(value??copy.attestationPhrase);
      // A confirm attempt has ended when no status work runs and no dismissal is confirming; then a fixed settle.
      async function settled(){for(let i=0;i<300;i++){const v=await viewOf();if(!v.statusRunning&&v.dismissal?.stage!=="confirming")break;await page.waitForTimeout(100);}await page.waitForTimeout(500);return Date.now();}
      async function confirmClick(){const at=Date.now();await page.getByRole("button",{name:copy.confirm}).click();await settled();return at;}
      const noBuild=end=>{const phases=record.layout.samples.slice(i0,end).map(x=>x.phase);record.dismiss.phases=[...new Set(phases)];assert(!phases.some(p=>["building","review","signing","checking","submitting"].includes(p)),"NO_BUILD_DURING_DISMISSAL");};
      async function cutoff(){record.statusCutoff=Date.now();const end=record.layout.samples.length;assert.deepEqual(await walletAt(),baseline,"STATUS_ZERO_WALLET_CALLS");noBuild(end);}
      // The full dismissal: offer at TTL+5 (tips follow the clock), open, the exact phrase, Confirm; then the dismissed state and nothing new stored.
      async function dismissAll(spender){
       st.consumed=spender;await follow(TTL+5n);const checkAt=await check("not-found:EXPIRED_UNSEEN");
       assert.equal(await statusText(),R.expiredUnseen,"DISMISS_STATUS_TEXT");assert.equal(await offerCount(),1,"DISMISS_OFFERED");await retained("RECORD_RETAINED_ON_OFFER");
       assert(st.rowsServed.length>0&&st.rowsServed.every(x=>x.ownKey&&x.consumed===spender),"ROWS_SERVED_WITH_CONSUMED");
       await open();const lines=await region().locator("p").allInnerTexts();record.dismiss.region=lines;assert(lines.includes(copy.disclosure),"DISCLOSURE_COPY");
       if(spender===null)assert(!lines.includes(copy.spentElsewhere),"NO_SPENT_ELSEWHERE_LINE");else assert(lines.includes(copy.spentElsewhere),"SPENT_ELSEWHERE_LINE");
       const before=await storageKeys();await fill();await confirmClick();const doneAt=Date.now();
       assert.equal(await stored(),null,"DISMISSED_RECORD_REMOVED");
       assert.equal(await statusText(),R.dismissed,"DISMISSED_COPY");const v=await viewOf();assert.equal(v.statusReason,"dismissed:USER","DISMISSED_REASON");
       assert(v.dismissed&&v.dismissed.txId===golden.txId,"DISMISSED_VIEW_ID");assert.equal(v.confirmation,null,"DISMISSED_NOT_CONFIRMED");
       const shown=await dismissedRegion().innerText(),code=dismissedRegion().locator("code");assert(shown.includes(copy.dismissedCaption)&&(await code.innerText())===golden.txId,"DISMISSED_REGION");
       assert.notEqual(await code.evaluate(e=>getComputedStyle(e).userSelect),"none","DISMISSED_ID_COPYABLE");
       const body=await page.locator('#delegate').innerText();assert(!body.includes("outcome pending or unknown")&&!body.includes("confirmed on chain"),"DISMISSED_NO_OTHER_CAPTION");
       const after=await storageKeys();record.dismiss.storage={before,after};
       assert(before.local.includes("easy1staking:delegation-recovery")&&JSON.stringify(after.local)===JSON.stringify(before.local.filter(k=>k!=="easy1staking:delegation-recovery"))&&after.session.every(k=>k.startsWith("synthetic:")),"NOTHING_NEW_STORED");
       const span=record.http.filter(x=>x.at>=checkAt&&x.at<=doneAt);record.dismiss.span=span.map(x=>x.method+" "+x.path);
       assert.equal(span.filter(x=>x.path===rowsPath).length,2,"TWO_ELIGIBILITY_ROW_READS");
       assert.deepEqual(span.filter(x=>!(x.method==="GET"&&(x.path==="/blocks/latest"||x.path===rowsPath||x.path==="/txs/"+golden.txId||x.path.startsWith("/txs/"+golden.txId+"/")))).map(x=>x.method+" "+x.path),[],"NO_OTHER_READS_DURING_DISMISSAL");
      }
      const dismissedKept=async label=>{const n=await dismissedRegion().count(),shown=n?await dismissedRegion().innerText():"",code=n?await dismissedRegion().locator("code").innerText():"";assert(n===1&&shown.includes(copy.dismissedCaption)&&code===golden.txId,label);};
      async function reconnect(){
       await pickWallet(page);
       await page.waitForFunction(()=>["refused","already-EASY1","ready","unavailable"].includes(window.synthetic.renderedPhase()),{},{timeout:20000,polling:100});await page.waitForTimeout(500);
       const v=await viewOf();record.dismiss.reconnect={text:await statusText(),phase:v.phase,failureReason:v.failureReason};return v;
      }
      // Copy and accessibility cases: the focused element, whether it is the status line and has a box, and the status text when it is.
      const focused=()=>page.evaluate(()=>{const e=document.activeElement,s=document.querySelector('#delegate [role="status"]'),own=!!e&&e!==document.body,r=own?e.getBoundingClientRect():null;
       return{tag:e?e.tagName:null,id:own&&e.id?e.id:null,label:own?(e.textContent||"").trim().slice(0,80):null,statusLine:!!s&&e===s,visible:!!r&&r.width>0&&r.height>0,text:!!s&&e===s?s.textContent:null};});
      if(name==="dismiss-poll-after-expiry"){
       // The automatic poll runs past TTL within its budget; it never asks for eligibility, so no offer, no expired-unseen phase and no rows read until the apology.
       let offered=0;const started=Date.now();
       while(!/^Sorry, we couldn't confirm/.test(await statusText())&&Date.now()-started<90000){offered+=await offerCount();await page.waitForTimeout(250);}
       const phases=record.layout.samples.map(x=>x.phase),tips=record.http.filter(x=>x.at>postAt&&x.path==="/blocks/latest").map(x=>x.slot);
       record.dismiss.poll={offered,phases:[...new Set(phases)],rows:rowsReads(postAt),lookups:st.lookups,tips,text:await statusText()};
       assert(record.dismiss.poll.text===apology&&offered===0&&await offerCount()===0&&!phases.includes("expired-unseen")&&rowsReads(postAt)===0,"NO_DISMISSAL_DURING_POLL");
       assert(st.lookups>0&&tips.some(s=>s>=Number(TTL)),"POLL_RAN_PAST_TTL");
       await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");await retained("RECORD_RETAINED_ON_OFFER");
      }else if(name==="dismiss-after-report"){
       // The reported text, then the existing check and manual dismissal after expiry.
       const rep=fixture.submitCopy.reported;for(const t0=Date.now();Date.now()-t0<20000&&![rep,apology].includes(await statusText());)await page.waitForTimeout(100);await page.waitForTimeout(1000);assert.equal(await statusText(),rep,"REPORTED_TEXT");
       await dismissAll(null);await cutoff();
      }else if(name==="dismiss-reported-seen-then-404"){
       // Before the TTL (tips follow the clock): a witnessed ID drops the report, and a later 404 does not resurrect it.
       const rep=fixture.submitCopy.reported;for(const t0=Date.now();Date.now()-t0<20000&&![rep,apology].includes(await statusText());)await page.waitForTimeout(100);await page.waitForTimeout(1000);assert.equal(await statusText(),rep,"REPORTED_TEXT");
       st.found=true;st.lagCbor=true;await check("pending:INDEX_LAG");
       {const v=await viewOf();assert(await statusText()===apology&&v.reported===false&&!(await page.locator('#delegate').innerText()).includes(fixture.submitCopy.reportedCaption),"REPORT_GONE_ON_SEEN");}
       assert.equal(await page.getByRole("button",{name:fixture.retryCopy.offer,exact:true}).count(),0,"NO_RETRY_AFTER_SEEN");
       st.found=false;st.inclusion=null;await check("not-found:NOT_FOUND");
       {const v=await viewOf();assert(await statusText()===apology&&v.reported===false,"NO_REPORT_RESURRECTION");}
       await retained("RECORD_RETAINED_AFTER_LATER_404");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");await cutoff();
      }else if(name==="dismiss-reported-spent-by-id"){
       // A spend by its own ID drops the report; a later busy check does not resurrect it.
       const rep=fixture.submitCopy.reported;for(const t0=Date.now();Date.now()-t0<20000&&![rep,apology].includes(await statusText());)await page.waitForTimeout(100);await page.waitForTimeout(1000);assert.equal(await statusText(),rep,"REPORTED_TEXT");
       st.consumed=golden.txId;await follow(TTL+5n);await check("inconsistent:SPENT_BY_ID");
       assert.equal(await statusText(),R.spentById,"DISMISS_STATUS_TEXT");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");await retained("RECORD_RETAINED_ON_SPENT_BY_ID");
       {const v=await viewOf();assert(v.reported===false&&!(await page.locator('#delegate').innerText()).includes(fixture.submitCopy.reportedCaption),"REPORT_GONE_ON_SPENT");}
       const second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor({timeout:15000}).catch(()=>{});
       await second.evaluate(()=>{window.held=navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},()=>new Promise(r=>{window.releaseHeld=r;}));});
       await second.waitForFunction(()=>typeof window.releaseHeld==="function",{},{timeout:15000}).catch(()=>{});
       const clickAt=Date.now();await page.getByRole("button",{name:"Check status"}).click({timeout:15000}).catch(()=>{});await page.waitForTimeout(1000);
       for(const t1=Date.now();Date.now()-t1<10000&&(await viewOf()).statusRunning;)await page.waitForTimeout(100);await page.waitForTimeout(500);
       {const v=await viewOf();record.reportedBusy={text:await statusText(),statusReason:v.statusReason,reported:v.reported,reads:reads(clickAt).length};assert(await statusText()===apology&&v.reported===false&&reads(clickAt).length===0,"NO_REPORT_AFTER_SPENT");}
       await second.evaluate(()=>window.releaseHeld()).catch(()=>{});await second.close();await cutoff();
      }else if(name==="dismiss-recheck-withdraws"){
       // A new deliberate check while the offer is live withdraws it first; this check finds a spend by the ID, so no offer remains.
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");
       st.consumed=golden.txId;await check("inconsistent:SPENT_BY_ID");
       const v=await viewOf();record.dismiss.recheck={offers:await offerCount(),dismissal:v.dismissal,regions:await region().count(),text:await statusText()};
       assert(record.dismiss.recheck.offers===0&&v.dismissal===null&&record.dismiss.recheck.regions===0,"NO_DISMISS_OFFER_AFTER_RECHECK");
       assert.equal(record.dismiss.recheck.text,R.spentById,"DISMISS_STATUS_TEXT");
       await retained("RECORD_RETAINED_ON_SPENT_BY_ID");await cutoff();
      }else if(name==="dismiss-cross-id"){
       // A is confirmed, so witnessed; another tab then writes pending B with A's TTL. A's witness does not block B's own eligible offer.
       await follow(TTL+5n);st.found=true;st.inclusionSlot=TTL-10n;await check("confirmed:CONFIRMED");await confirmedState("This stake account currently delegates to EASY1.");
       const other=fixture.otherTabRecord,second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
       await second.evaluate(r=>navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},async()=>{localStorage.setItem("easy1staking:delegation-recovery",r);}),JSON.stringify(other));await second.close();
       await page.waitForTimeout(1000);record.dismiss.crossId={text:await statusText(),txId:(await viewOf()).txId};assert(record.dismiss.crossId.text===otherPendingText&&record.dismiss.crossId.txId===other.txId,"OTHER_PENDING_MESSAGE");
       await check("not-found:EXPIRED_UNSEEN");
       const v=await viewOf();Object.assign(record.dismiss.crossId,{offers:await offerCount(),dismissal:v.dismissal,crossRows:st.rowsServed.filter(x=>x.crossId).length});
       assert(record.dismiss.crossId.offers===1&&v.dismissal?.txId===other.txId,"CROSS_ID_OFFERED");
       await cutoff();
      }else if(name==="dismiss-keep-hides-retry"){
       // The first POST answered 500: the outcome is unknown, this page keeps the signed bytes and offers the resend after the apology.
       // A deliberate check past the TTL then finds the ID expired and unseen; after Keep this page does not offer the resend for that ID again.
       const rc=fixture.retryCopy,resend=()=>page.getByRole("button",{name:rc.offer,exact:true}).count();
       for(const t0=Date.now();Date.now()-t0<20000&&await statusText()!==apology;)await page.waitForTimeout(100);await page.waitForTimeout(500);
       {const v=await viewOf();record.keepHidesRetry={before:{text:await statusText(),resend:await resend(),canRetry:v.canRetry}};
        assert(record.keepHidesRetry.before.text===apology&&record.keepHidesRetry.before.resend===1&&v.canRetry===true,"RETRY_OFFERED_BEFORE_CHECK");}
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");
       record.keepHidesRetry.withOffer={resend:await resend(),canRetry:(await viewOf()).canRetry};assert(record.keepHidesRetry.withOffer.resend===0&&record.keepHidesRetry.withOffer.canRetry===false,"NO_RETRY_WITH_OFFER");
       await open();await page.getByRole("button",{name:copy.keep}).click();await page.waitForTimeout(300);
       assert.equal(await statusText(),R.kept,"KEPT_COPY");
       {const v=await viewOf();record.keepHidesRetry.afterKeep={resend:await resend(),canRetry:v.canRetry,notes:await page.getByText(rc.note,{exact:true}).count(),statusReason:v.statusReason,phase:v.phase};
        assert(record.keepHidesRetry.afterKeep.resend===0&&v.canRetry===false&&record.keepHidesRetry.afterKeep.notes===0,"NO_RETRY_AFTER_EXPIRY");}
       await retained("RECORD_RETAINED_ON_KEEP");await cutoff();
      }else if(name==="dismiss-focus-keep"){
       // The keyboard path: Enter on the offer, then Enter on Keep. Focus that falls to the body moves to the attestation input on open and to the
       // status line on close; focus held elsewhere stays. Every observation is recorded before any assertion, so the record shows each one.
       const a11y=record.a11y={reviewRegion:record.reviewRegion??null};
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");
       await page.getByRole("button",{name:copy.offer}).focus();await page.keyboard.press("Enter");await region().waitFor({timeout:5000});await page.waitForTimeout(300);
       a11y.open={focus:await focused(),region:await page.getByRole("region",{name:copy.region,exact:true}).count()};
       await page.getByRole("button",{name:copy.keep}).focus();await page.keyboard.press("Enter");await page.waitForTimeout(300);
       a11y.keep={focus:await focused(),text:await statusText(),region:await region().count()};
       // A second offer, closed by the controller's Keep while focus rests on Check status: the page leaves that focus where it is.
       await check("not-found:EXPIRED_UNSEEN");await page.getByRole("button",{name:copy.offer}).focus();await page.keyboard.press("Enter");await region().waitFor({timeout:5000});await page.waitForTimeout(300);
       await page.getByRole("button",{name:"Check status"}).focus();await testController();await page.evaluate(()=>{const c=window.testController;c.closeDismissal(c.getView().dismissal);});await page.waitForTimeout(300);
       a11y.elsewhere={focus:await focused(),text:await statusText(),region:await region().count()};
       assert.equal(a11y.open.focus.id,"dismiss-attestation","DISMISS_OPEN_FOCUS");
       assert.equal(a11y.open.region,1,"DISMISS_REGION_ROLE");
       assert(a11y.keep.region===0&&a11y.keep.text===R.kept,"KEPT_COPY");
       assert(a11y.keep.focus.statusLine&&a11y.keep.focus.visible&&a11y.keep.focus.text===R.kept,"DISMISS_KEEP_FOCUS");
       assert(a11y.elsewhere.region===0&&a11y.elsewhere.text===R.kept&&a11y.elsewhere.focus.tag==="BUTTON"&&a11y.elsewhere.focus.label==="Check status","DISMISS_FOCUS_LEFT_ELSEWHERE");
       assert.equal(a11y.reviewRegion,1,"REVIEW_REGION_ROLE");
       await retained("RECORD_RETAINED_ON_KEEP");await cutoff();
      }else if(name==="dismiss-focus-confirm"){
       // Confirm removes the record: focus moves to the status line, which reads the dismissed text, and the dismissed record is a named region.
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");await open();await fill();await confirmClick();
       const a11y=record.a11y={confirm:{focus:await focused(),text:await statusText(),stored:await stored(),dismissedRegion:await page.getByRole("region",{name:copy.dismissedRegion,exact:true}).count()}};
       assert(a11y.confirm.stored===null&&a11y.confirm.text===R.dismissed,"DISMISSED_COPY");
       assert(a11y.confirm.focus.statusLine&&a11y.confirm.focus.visible&&a11y.confirm.focus.text===R.dismissed,"DISMISS_CONFIRM_FOCUS");
       assert.equal(a11y.confirm.dismissedRegion,1,"DISMISSED_REGION_ROLE");
       await cutoff();
      }else if(name==="dismiss-focus-confirmed"){
       // The confirm recheck finds the transaction included: focus moves to the status line, which reads the confirmation, and the confirmation is a named region.
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");await open();await fill();
       st.found=true;st.inclusionSlot=TTL-10n;await confirmClick();await confirmedState("This stake account currently delegates to EASY1.");
       const a11y=record.a11y={confirmed:{focus:await focused(),text:await statusText(),region:await page.getByRole("region",{name:"Delegation confirmation",exact:true}).count()}};
       assert(a11y.confirmed.focus.statusLine&&a11y.confirmed.focus.visible&&a11y.confirmed.focus.text===a11y.confirmed.text,"DISMISS_CONFIRMED_FOCUS");
       assert.equal(a11y.confirmed.region,1,"CONFIRMATION_REGION_ROLE");
       await cutoff();
      }else if(name==="dismiss-expired"){
       await dismissAll(null);await cutoff();
       // Reconnect after the cutoff: a fresh review builds and is never approved.
       const v=await reconnect();assert.equal(v.phase,"ready","RECONNECT_READY");await page.getByRole("button",{name:"Delegate to EASY1"}).waitFor({timeout:5000});
       await dismissedKept("DISMISSED_LABEL_KEPT_AFTER_CONNECT");
       await page.getByRole("button",{name:"Delegate to EASY1"}).click();await page.getByRole("button",{name:"Confirm in wallet"}).waitFor({timeout:20000});
       await dismissedKept("DISMISSED_LABEL_KEPT_AFTER_REVIEW");
       assert(await page.evaluate(()=>window.synthetic.signCalls)===1&&record.posts.length===1,"OWN_REVIEW_NOT_APPROVED");
      }else if(name==="dismiss-at-ttl"){
       assert.equal(await offerCount(),0,"NO_OFFER_BEFORE_CHECK");await pin(TTL);await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");
       assert.equal(await page.getByText(copy.priorNotice,{exact:true}).count(),1,"PRIOR_NOTICE_COPY");await retained("RECORD_RETAINED_ON_OFFER");
       assert((await viewOf()).confirmation===null&&await page.locator('[aria-label="Delegation confirmation"]').count()===0,"NOTHING_CONFIRMED");
      }else if(name==="dismiss-before-expiry"){
       // The tip is fresh at TTL-1 while the local clock is past the TTL's wall time: only the eligibility guard decides.
       st.pinned=tipAt(TTL-1n);await clockTo(slotTime(TTL-1n)+20000);const at=await check("not-found:NOT_FOUND");
       assert.equal(await statusText(),apology,"APOLOGY_BEFORE_EXPIRY");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");assert.equal(rowsReads(at),0,"NO_ELIGIBILITY_READS_BEFORE_EXPIRY");await retained("RECORD_RETAINED_BEFORE_EXPIRY");
      }else if(name==="dismiss-spent-by-id"){
       st.consumed=golden.txId;await follow(TTL+5n);await check("inconsistent:SPENT_BY_ID");
       assert.equal(await statusText(),R.spentById,"DISMISS_STATUS_TEXT");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");await retained("RECORD_RETAINED_ON_SPENT_BY_ID");
       // A later all-null answer does not erase the page-lifetime spend veto.
       st.consumed=null;await check("not-found:EXPIRED_UNSEEN");
       assert.equal(await statusText(),R.spentById,"LATER_404_DOES_NOT_ERASE");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");await retained("RECORD_RETAINED_AFTER_LATER_404");
      }else if(name==="dismiss-spent-elsewhere"){
       await dismissAll(id(0x5b5b));await cutoff();
       const v=await reconnect();
       assert.equal(record.dismiss.reconnect.text,"Not available","SOURCE_FALLBACK_COPY");assert.equal(v.failureReason,"source:INPUT","SOURCE_INPUT_REASON");
       assert.equal(v.canReassess,true,"PASSIVE_INPUT_DELIBERATE_ACTION");await page.getByRole("button",{name:"Delegate to EASY1",exact:true}).click();
       await page.waitForFunction(()=>window.synthetic.renderedPhase()==="refused");
       const repeated=await currentView();assert.equal(repeated.failureReason,"source:INPUT","DELIBERATE_INPUT_REASON");assert.equal(await statusLine(),"Current chain information could not be verified. Use your wallet directly or reconnect later.","DELIBERATE_INPUT_SPECIFIC_COPY");
       assert.equal(await page.getByRole("button",{name:"Delegate to EASY1"}).count(),0,"NO_BUILD_AFTER_SPENT_ELSEWHERE");assert.equal(await page.getByRole("button",{name:"Confirm in wallet"}).count(),0,"DELIBERATE_INPUT_NO_REVIEW");
      }else if(name==="dismiss-missing-rows"){
       await follow(TTL+5n);await check("unavailable:INPUT_ROWS");
       assert.equal(await statusText(),apology,"APOLOGY_ON_MISSING_ROWS");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");await retained("RECORD_RETAINED_ON_MISSING_ROWS");
      }else if(name==="dismiss-then-already-easy1"){
       await dismissAll(null);await cutoff();
       s.txs[chain.registrationId].delegation_count=1;
       s.routes.set(`/txs/${chain.registrationId}/delegations`,[{cert_index:0,index:0,address:account,pool_id:chain.poolId,active_epoch:666}]);
       s.routes.set("/accounts/"+account+"/delegations",[{...s.history(chain.registrationId),pool_id:chain.poolId,amount:"0",active_epoch:666}]);s.routes.get("/accounts/"+account).pool_id=chain.poolId;
       await reconnect();assert.equal(record.dismiss.reconnect.text,"This account already delegates to EASY1. No transaction is needed.","ALREADY_EASY1_COPY");
       assert.equal(await page.getByRole("button",{name:"Delegate to EASY1"}).count(),0,"NO_BUILD_WHEN_ALREADY_EASY1");await dismissedKept("DISMISSED_LABEL_KEPT_AFTER_CONNECT");
      }else if(name==="dismiss-cancel"){
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");await open();await fill();const typedAt=Date.now();await page.waitForTimeout(3000);
       const locks=await page.evaluate(()=>navigator.locks.query());record.dismiss.typing={reads:reads(typedAt).length,held:locks.held.length};
       assert.equal(reads(typedAt).length,0,"NO_READS_WHILE_TYPING");await retained("RECORD_RETAINED_WHILE_TYPING");assert.equal(locks.held.length,0,"LOCK_NOT_HELD_WHILE_TYPING");
       await page.getByRole("button",{name:copy.keep}).click();await page.waitForTimeout(300);
       let v=await viewOf();assert(await region().count()===0&&await offerCount()===0&&v.dismissal===null,"KEEP_CLOSES_OFFER");
       assert.equal(await statusText(),R.kept,"KEPT_COPY");assert.equal(v.statusReason,"dismiss:KEPT","KEPT_REASON");await retained("RECORD_RETAINED_ON_KEEP");
       // Keep during the confirm recheck: the held rows read is abandoned and no removal follows its end.
       await check("not-found:EXPIRED_UNSEEN");await open();await fill();st.holdRows=true;await page.getByRole("button",{name:copy.confirm}).click();
       await until(()=>st.heldAt!==undefined,15000,"RECHECK_HELD");const keepAt=Date.now();await page.getByRole("button",{name:copy.keep}).click();await page.waitForTimeout(300);
       v=await viewOf();assert.equal(await statusText(),R.kept,"KEPT_COPY_DURING_RECHECK");assert.equal(v.statusReason,"dismiss:KEPT","KEPT_REASON_DURING_RECHECK");await retained("RECORD_RETAINED_ON_CANCEL");
       await until(()=>st.heldUntil!==undefined,10000,"HOLD_ENDED");await page.waitForTimeout(2000);await retained("NO_REMOVAL_AFTER_HOLD");
       // After Keep the recheck is abandoned: no provider read follows the click, and the kept reason stays.
       record.dismiss.afterKeep={reads:reads(keepAt).map(x=>x.method+" "+x.path)};assert.deepEqual(record.dismiss.afterKeep.reads,[],"NO_READS_AFTER_KEEP");assert.equal((await viewOf()).statusReason,"dismiss:KEPT","KEPT_REASON_AFTER_HOLD");
       assert.equal(await statusText(),R.kept,"KEPT_AFTER_HOLD");
      }else if(name==="dismiss-without-attestation"){
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");await open();await testController();
       const callAt=Date.now();record.dismiss.calls=await page.evaluate(async()=>{const c=window.testController,v=c.getView().dismissal;const a=await c.confirmDismissal(v,"");const b=await c.confirmDismissal(v,"i checked this id");return{empty:a===undefined,folded:b===undefined};});
       await page.waitForTimeout(3000);await retained("RECORD_RETAINED_WITHOUT_ATTESTATION");
       assert.equal(reads(callAt).length,0,"NO_STATUS_READS_WITHOUT_ATTESTATION");assert.equal((await viewOf()).dismissal?.stage,"open","STAGE_STILL_OPEN");
       await fill("I checked this");assert(await page.getByRole("button",{name:copy.confirm}).isDisabled(),"CONFIRM_DISABLED_WITHOUT_PHRASE");
       await fill();assert(await page.getByRole("button",{name:copy.confirm}).isEnabled(),"CONFIRM_ENABLED_WITH_PHRASE");
      }else if(name==="dismiss-double-confirm"){
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");await open();await fill();await testController();
       const callAt=Date.now();await page.evaluate(phrase=>{const c=window.testController,v=c.getView().dismissal;c.confirmDismissal(v,phrase);c.confirmDismissal(v,phrase);},copy.attestationPhrase);
       await settled();await page.waitForTimeout(1000);record.dismiss.double={lookups:lookupsAfter(callAt),rows:rowsReads(callAt)};
       assert(lookupsAfter(callAt)===1&&rowsReads(callAt)===1,"ONE_RECHECK");assert.equal(await stored(),null,"DISMISSED_ONCE");assert.equal(await statusText(),R.dismissed,"DISMISSED_COPY");
       assert.deepEqual(record.errors,[],"NO_PAGE_ERROR");
      }else if(name==="dismiss-reload"){
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");await open();await fill();await cutoff();
       await page.evaluate(()=>sessionStorage.setItem("synthetic:throwingWallet","1"));const reloadAt=Date.now();await page.reload();await page.locator('#delegate [role="status"]').waitFor();
       await page.getByRole("button",{name:"Check status"}).waitFor({timeout:15000});await page.waitForTimeout(3000);
       assert(await region().count()===0&&await offerCount()===0,"NO_OFFER_AFTER_RELOAD");assert.equal(await page.getByText(copy.priorNotice,{exact:true}).count(),1,"PRIOR_NOTICE_AFTER_RELOAD");
       await retained("RECORD_RETAINED_AFTER_RELOAD");assert.equal(reads(reloadAt).length,0,"NO_AUTOMATIC_READS_AFTER_RELOAD");
       assert.deepEqual(await walletAt(),{enableCalls:0,signCalls:0,walletReads:0,throwing:0},"ZERO_WALLET_CALLS_AFTER_RELOAD");
      }else if(name==="dismiss-busy"){
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");await open();await fill();
       const second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
       await second.evaluate(()=>{window.held=navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},()=>new Promise(r=>{window.releaseHeld=r;}));});
       await second.waitForFunction(()=>typeof window.releaseHeld==="function",{},{timeout:15000});
       const clickAt=await confirmClick(),v=await viewOf();
       assert.equal(await statusText(),R.kept,"KEPT_COPY_ON_BUSY");assert.equal(v.statusReason,"dismiss:BUSY","BUSY_REASON");await retained("RECORD_RETAINED_ON_BUSY");assert.equal(reads(clickAt).length,0,"NO_STATUS_READS_WHEN_BUSY");
       await second.evaluate(()=>window.releaseHeld());await second.close();
      }else if(name==="dismiss-dispose"){
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");await open();await fill();st.holdRows=true;await page.getByRole("button",{name:copy.confirm}).click();
       await until(()=>st.heldAt!==undefined,15000,"RECHECK_HELD");await page.locator('a[aria-label="easy1staking home"]').first().click();const navAt=Date.now();await page.waitForURL(origin+"/",{timeout:20000});
       // The held rows read is released only after the panel has unmounted, so the recheck can never finish first (the former race).
       await page.locator("#delegate").waitFor({state:"detached",timeout:15000});record.dismiss.detachedAt=Date.now();await page.waitForTimeout(1000);st.releaseRows();
       await until(()=>st.heldUntil!==undefined,10000,"HOLD_ENDED");await page.waitForTimeout(3000);
       record.dismiss.dispose={raw:await stored(),reads:reads(navAt+1000).map(x=>x.path),heldFulfilment:st.heldFulfilment??null,heldOutcome:st.heldOutcome??null,heldAt:st.heldAt??null,detachedAt:record.dismiss.detachedAt??null,releasedAt:st.releasedAt??null,heldUntil:st.heldUntil??null,releaseAfterTimeout:st.releaseAfterTimeout??null,heldServed:st.rowsServed.filter(x=>x.held).length};
       const dd=record.dismiss.dispose;assert(dd.heldOutcome==="released"&&dd.detachedAt!==null&&dd.detachedAt<dd.releasedAt&&dd.releasedAt<=dd.heldUntil&&dd.heldServed===1,"HELD_ROWS_RELEASED_AFTER_DETACH");
       assert(record.dismiss.dispose.raw&&JSON.parse(record.dismiss.dispose.raw).txId===golden.txId,"DISMISS_DISPOSE_RETAINS_RECORD");assert.deepEqual(record.dismiss.dispose.reads,[],"NO_READS_AFTER_DISPOSE");
      }else if(name==="dismiss-stale-record"){
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");await open();await fill();
       // A second tab rewrites the same-ID record under the origin lock with stage "unknown"; the open offer stays until Confirm.
       const original=await stored(),changed=JSON.stringify({...JSON.parse(original),stage:"unknown"}),second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
       await second.evaluate(r=>navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},async()=>{localStorage.setItem("easy1staking:delegation-recovery",r);}),changed);await page.waitForTimeout(1000);
       assert((await viewOf()).dismissal?.stage==="open"&&await region().count()===1,"OFFER_KEPT_ON_SAME_ID_UPDATE");
       await confirmClick();assert.equal(await stored(),changed,"RECORD_RETAINED_AFTER_CHANGE");
       let v=await viewOf();assert.equal(await statusText(),R.kept,"KEPT_COPY_ON_CHANGE");assert.equal(v.statusReason,"dismiss:RESOLUTION","RESOLUTION_REASON");
       // A new deliberate check binds a new offer to the rewritten record; its removal in the other tab withdraws the offer and heals nothing.
       await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");
       await second.evaluate(()=>navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},async()=>{localStorage.removeItem("easy1staking:delegation-recovery");}));await second.close();await page.waitForTimeout(1000);
       v=await viewOf();assert.equal(await statusText(),changedText,"CHANGED_ON_REMOVAL");assert(v.dismissal===null&&await offerCount()===0&&await region().count()===0,"NO_OFFER_AFTER_REMOVAL");
       assert(!v.canCheckStatus&&await page.getByRole("button",{name:"Check status"}).count()===0,"NO_CHECK_STATUS");assert.equal(await stored(),null,"NOTHING_HEALED");
      }else if(name==="dismiss-rollback-on-confirm"){
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");await open();await fill();st.rollback={reads:0};await confirmClick();
       const v=await viewOf();record.statusReason=v.statusReason;record.dismiss.rollback=st.rollback;
       assert.equal(v.statusReason,"unavailable:TIP","CONFIRM_RECHECK_REASON");assert.equal(await statusText(),R.kept,"KEPT_COPY_ON_ROLLBACK");await retained("RECORD_RETAINED_ON_ROLLBACK");
       assert(v.dismissal===null&&await offerCount()===0&&await region().count()===0,"NO_OFFER_AFTER_ROLLBACK");
      }else if(name==="dismiss-confirmed-on-confirm"){
       // Offer on a 404; the confirm recheck finds a coherent inclusion at TTL-10 that landed before expiry behind the lagging index.
       await follow(TTL+5n);await check("not-found:EXPIRED_UNSEEN");assert.equal(await offerCount(),1,"DISMISS_OFFERED");await open();await fill();
       st.found=true;st.inclusionSlot=TTL-10n;await confirmClick();
       await confirmedState("This stake account currently delegates to EASY1.");
       const v=await viewOf();record.statusReason=v.statusReason;assert.equal(v.statusReason,"confirmed:CONFIRMED","CONFIRMED_ON_CONFIRM_REASON");assert.equal(v.dismissed,null,"NOT_DISMISSED");
       assert.equal(await page.getByText(copy.dismissedCaption,{exact:false}).count(),0,"NO_DISMISSED_CAPTION");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");
       assert.deepEqual(await walletAt(),baseline,"STATUS_ZERO_WALLET_CALLS");
      }else if(name==="dismiss-seen-then-404"){
       // A credible inclusion (TTL-10) whose first cbor read lags latches the witness; the route then forgets it.
       await follow(TTL+5n);st.found=true;st.inclusionSlot=TTL-10n;st.lagCbor=true;await check("pending:INDEX_LAG");
       assert.equal(await statusText(),apology,"APOLOGY_ON_INDEX_LAG");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");
       st.found=false;st.inclusion=null;await check("not-found:EXPIRED_UNSEEN");
       assert.equal(await statusText(),R.seenUnverified,"DISMISS_STATUS_TEXT");assert.equal(await offerCount(),0,"NO_DISMISS_OFFER");await retained("RECORD_RETAINED_AFTER_SEEN");
      }else throw Error("UNHANDLED_DISMISS_CASE "+name);
      if(record.statusCutoff===undefined)noBuild(record.layout.samples.length);
     }else if(name.startsWith("retry-")){
      // W7 deliberate retry of identical signed bytes. Common path: the first POST answered 500 after the page clock moved +181 s, so the
      // unknown text and then the apology show with zero status reads. RETRY_OFFERED is the first slice-dependent assertion. After a click
      // the exact retryReason is asserted first, then failureReason and statusReason where named, then the exact status line.
      const rc=fixture.retryCopy,TTL=baseSlot+600n,slotTime=n=>baseTime+Number(n-baseSlot)*1000;
      const unknownText="Submission outcome is unknown. Keep this transaction ID; do not build or send another delegation.",haltUnknown="Submission outcome is unknown. Keep this transaction ID and check from this browser.";
      const submittedText="Submitted to Blockfrost. Chain confirmation is still pending. Keep the ID for independent checking.",busyText="Another delegation operation is active in this browser.";
      const tipAt=n=>({slot:Number(n),epoch:664,hash:n===baseSlot?chain.tipHash:id(Number(n)),height:Number(n-100000000n),time:slotTime(n)/1000});
      const clockTo=target=>page.evaluate(t=>{window.synthetic.clockDeltaMs+=t-Date.now();},target);
      const offerCount=()=>page.getByRole("button",{name:rc.offer,exact:true}).count(),storageKeys=()=>page.evaluate(()=>({local:Object.keys(localStorage).sort(),session:Object.keys(sessionStorage).sort()}));
      const reads=after=>record.http.filter(x=>x.at>after),slotOf=clock=>Number(baseSlot)+Math.floor((clock-baseTime)/1000);
      const testController=()=>page.evaluate(()=>{let fiber=Object.entries(document.getElementById('delegate')).find(([k])=>k.startsWith('__reactFiber$'))[1];for(;fiber;fiber=fiber.return){let state=fiber.memoizedState;while(state){const c=state.memoizedState?.current;if(c?.getView&&c?.approve){window.testController=c;return;}state=state.next;}}throw Error('CONTROLLER_REF_NOT_FOUND');});
      record.retry={clicks:[]};
      if(name==="retry-after-report")await page.getByText(fixture.submitCopy.reported,{exact:true}).waitFor({timeout:20000}).catch(()=>{});
      else await page.getByText(apology,{exact:true}).waitFor({timeout:20000});await page.waitForTimeout(300);
      const emitted=()=>page.evaluate(()=>window.syntheticViews||[]).catch(()=>[]);
      const common={sampled:[...new Set(record.layout.samples.slice(st.samplesAtFirstPost).map(x=>x.status))],emitted:await emitted(),text:await statusText(),statusReads:statusReads(postAt),view:await viewOf()};
      const firstUnknown=common.emitted.findIndex(x=>x.message===unknownText),lastApology=common.emitted.map(x=>x.message).lastIndexOf(apology);
      record.retry.before={sampled:common.sampled,emitted:common.emitted.map(x=>x.phase+": "+x.message.slice(0,40)),text:common.text,statusReads:common.statusReads,phase:common.view.phase,statusRunning:common.view.statusRunning,canCheckStatus:common.view.canCheckStatus,recovery:common.view.recovery.status,canRetry:common.view.canRetry??null};
      // retry-after-report: the first POST drew the reported validation error, so its text shows with phase unknown, then check-later.
      if(name==="retry-after-report"){const rep=fixture.submitCopy.reported,unknownAt=common.emitted.findIndex(x=>x.message===rep&&x.phase==="unknown"),laterAt=common.emitted.findIndex((x,i)=>i>unknownAt&&x.message===rep&&x.phase==="check-later");
       assert(unknownAt>=0&&laterAt>unknownAt&&common.text===rep&&common.statusReads===0,"COMMON_REPORTED");}
      else assert(firstUnknown>=0&&lastApology>firstUnknown&&common.text===apology&&common.statusReads===0,"COMMON_UNKNOWN_THEN_APOLOGY");
      assert(await offerCount()===1&&await page.getByText(rc.note,{exact:true}).count()===1,"RETRY_OFFERED");
      const R0=await stored(),keys0=await storageKeys();record.retry.R0=R0;record.retry.keys0=keys0;
      // Reads after a click are labelled for holds and pins; the cutoff of the read-only status check is the first click.
      const watch=(cfg={})=>{if(record.statusCutoff===undefined)record.statusCutoff=Date.now();st.rw={active:true,at:Date.now(),blocks:0,epochs:0,lookups:0,holds:cfg.holds||{},held:[],pinLabel:cfg.pinLabel??null,pinTip:cfg.pinTip??null,pinClock:cfg.pinClock??null};return st.rw.at;};
      async function settle(at,ms=60000){let v=await viewOf(),seenAt=null;while(v.retryReason===null&&Date.now()-at<ms){await page.waitForTimeout(100);v=await viewOf();}if(v.retryReason!==null)seenAt=Date.now();await page.waitForTimeout(500);v=await viewOf();
       const c={at,seenAt,retryReason:v.retryReason,failureReason:v.failureReason,statusReason:v.statusReason,phase:v.phase,text:await statusText(),reads:reads(at).map(x=>({path:x.path,at:x.at,label:x.retryLabel??null,slot:x.slot??null})),held:st.rw?.held??[],posts:record.posts.length};
       if(st.rw)st.rw.active=false;record.retry.clicks.push(c);record.retryReason=v.retryReason;record.failureReason=v.failureReason;record.statusReason=v.statusReason;return{v,c};}
      async function click(cfg,ms){const at=watch(cfg);await page.getByRole("button",{name:rc.offer,exact:true}).click();return settle(at,ms);}
      async function finish(o={}){
       if(record.statusCutoff===undefined)record.statusCutoff=Date.now();
       const phases=record.layout.samples.slice(st.samplesAtFirstPost).map(x=>x.phase);record.retry.phases=[...new Set(phases)];
       assert.equal(record.signatures.length,1,"RETRY_NO_RESIGN");if(!o.reloaded)assert.equal(await page.evaluate(()=>window.synthetic.signCalls),1,"RETRY_NO_RESIGN");
       assert(!phases.some(p=>["building","review","signing"].includes(p)),"RETRY_NO_REBUILD");
       if(!o.recordRemoved)assert.equal(await stored(),R0,"RECORD_UNCHANGED_BY_RETRY");
       const keys=await storageKeys();record.retry.keys=keys;assert(keys.local.every(k=>keys0.local.includes(k))&&keys.session.every(k=>k.startsWith("synthetic:")),"NOTHING_NEW_STORED");
       assert(record.posts.every(x=>x.hex===record.posts[0].hex),"RETRY_IDENTICAL_BYTES");
      }
      async function afterDrop(){await testController();const at=Date.now();await page.evaluate(()=>window.testController.retry());await page.waitForTimeout(3000);const v=await viewOf();
       record.retry.afterDrop={reads:reads(at).length,posts:record.posts.length,retryReason:v.retryReason};assert(record.retry.afterDrop.reads===0&&record.posts.length===1&&v.retryReason===null,"RETRY_CALL_AFTER_DROP_NO_EFFECT");}
      const reasons=(v,reason,failure,status)=>{assert.equal(v.retryReason,reason,"RETRY_REASON");if(failure!==undefined)assert.equal(v.failureReason,failure,"RETRY_FAILURE_REASON");if(status!==undefined)assert.equal(v.statusReason,status,"RETRY_STATUS_REASON");};
      if(name==="retry-same-bytes"){
       await page.waitForTimeout(3000);assert.equal(record.posts.length,1,"NO_AUTOMATIC_RETRY_BEFORE_CLICK");const i0=(await emitted()).length;
       const {v,c}=await click();reasons(v,"SENT",null,"not-found:NOT_FOUND");
       assert(record.lockAtPost&&record.lockAtPost.held.length===1,"RETRY_LOCK_HELD_AT_POST");
       const after=await emitted();record.retry.emittedAfterClick=after.slice(i0).map(x=>x.phase+": "+x.message.slice(0,40));assert(after.slice(i0).some(x=>x.phase==="submitted"&&x.message===submittedText),"RETRY_SUBMITTED_SAMPLED");
       const lookup=c.reads.findIndex(x=>x.path==="/txs/"+golden.txId),acct=c.reads.findIndex(x=>x.path==="/accounts/"+account);assert(lookup>=0&&acct>lookup,"RETRY_STATUS_BEFORE_ASSESSMENT");
       await page.getByText(apology,{exact:true}).waitFor({timeout:15000});assert.equal(await offerCount(),0,"NO_RETRY_AFTER_SENT");await finish();
      }else if(name==="retry-double-click"){
       await testController();const at=watch();await page.evaluate(async()=>{const c=window.testController;await Promise.all([c.retry(),c.retry()]);});
       const {v,c}=await settle(at);reasons(v,"SENT");assert.equal(c.reads.filter(x=>x.path==="/txs/"+golden.txId).length,1,"RETRY_SINGLE_FLIGHT");assert.deepEqual(record.errors,[],"NO_PAGE_ERROR");await finish();
      }else if(name==="retry-busy"){
       const second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();
       await second.evaluate(()=>{window.held=navigator.locks.request("easy1staking:delegation",{mode:"exclusive"},()=>new Promise(r=>{window.releaseHeld=r;}));});
       await second.waitForFunction(()=>typeof window.releaseHeld==="function",{},{timeout:15000});await page.bringToFront();
       const {v,c}=await click();reasons(v,"BUSY","coordination:BUSY");assert.equal(c.text,busyText,"RETRY_TEXT");assert.equal(c.reads.length,0,"RETRY_BUSY_NO_READS");
       await second.evaluate(()=>window.releaseHeld());await second.close();await page.bringToFront();await page.waitForTimeout(500);assert.equal(await offerCount(),1,"RETRY_OFFERED_AGAIN");await finish();
      }else if(name==="retry-record-changed"){
       // The other tab is open before the click; it removes the record while one prior-bound read (its first /epochs/latest) is held 3 s.
       const second=await context.newPage();await second.goto(origin+"/pool");await second.locator('#delegate [role="status"]').waitFor();await page.bringToFront();
       const pending=click({holds:{"epochs#3":3000}});await until(()=>st.rw&&st.rw.held.length>0,30000,"PRIOR_BOUND_READ_HELD");
       await second.evaluate(()=>{localStorage.removeItem("easy1staking:delegation-recovery");});record.retry.removedAt=Date.now();await second.close();
       const {v,c}=await pending;reasons(v,"CHANGED");assert.equal(c.text,changedText,"RETRY_TEXT");assert(record.retry.removedAt<c.held[0].until,"REMOVED_DURING_HOLD");
       assert.equal(await stored(),null,"RECORD_NOT_HEALED");assert.equal(await offerCount(),0,"NO_RETRY_BUTTON");await finish({recordRemoved:true});
      }else if(name==="retry-already-easy1"){
       s.txs[chain.registrationId].delegation_count=1;
       s.routes.set(`/txs/${chain.registrationId}/delegations`,[{cert_index:0,index:0,address:account,pool_id:chain.poolId,active_epoch:666}]);
       s.routes.set("/accounts/"+account+"/delegations",[{...s.history(chain.registrationId),pool_id:chain.poolId,amount:"0",active_epoch:666}]);s.routes.get("/accounts/"+account).pool_id=chain.poolId;
       const {v,c}=await click();reasons(v,"EASY1",undefined,"not-found:NOT_FOUND");assert.equal(c.text,rc.easy1,"RETRY_TEXT");
       assert(!(await page.locator('#delegate').innerText()).includes("No transaction is needed."),"NO_ALREADY_EASY1_ACK");assert.equal(await offerCount(),0,"NO_RETRY_BUTTON");await finish();
      }else if(name==="retry-confirmed-first"){
       const {v}=await click();reasons(v,"STATUS");await confirmedState("This stake account currently delegates to EASY1.");
       assert.equal((await viewOf()).statusReason,"confirmed:CONFIRMED","RETRY_STATUS_REASON");assert.equal(await offerCount(),0,"NO_RETRY_BUTTON");await finish({recordRemoved:true});
      }else if(name==="retry-seen-pending"){
       const {v,c}=await click();reasons(v,"STATUS",undefined,"pending:INDEX_LAG");assert.equal(c.text,rc.unresolved,"RETRY_TEXT");
       assert.equal(await stored(),R0,"RECORD_UNCHANGED_BY_RETRY");assert.equal(await offerCount(),0,"NO_RETRY_AFTER_LATCH");await finish();
      }else if(name==="retry-parameters-change"||name==="retry-pool-retiring"){
       if(name==="retry-parameters-change")s.routes.get('/epochs/664/parameters').min_fee_a=45;else s.routes.set('/pools/retiring',[{pool_id:chain.poolId,epoch:666}]);
       const {v,c}=await click();reasons(v,"STOPPED",name==="retry-parameters-change"?"source:COHERENCE":"source:INELIGIBLE");assert.equal(c.text,rc.stopped,"RETRY_TEXT");
       if(name==="retry-parameters-change")assert.equal(await offerCount(),1,"RETRY_OFFERED_AGAIN");await finish();
      }else if(["retry-presubmit-120","retry-presubmit-119","retry-wallclock-119"].includes(name)){
       // Boundary clock method: between sessions the page clock moves to 2 s before the boundary tip's slot time (tips follow the clock); the
       // prior-bound assessment's closing tip (its fifth /blocks/latest after the click) is served pinned at the boundary tip, and inside that
       // read the page clock moves forward (at most 5 s) to the stated page time.
       const [tip,offset]={"retry-presubmit-120":[TTL-120n,0],"retry-presubmit-119":[TTL-119n,0],"retry-wallclock-119":[TTL-121n,2500]}[name];
       st.pinned=null;await clockTo(slotTime(tip)-2000);const before=await page.evaluate(()=>Date.now());
       const {v,c}=await click({pinLabel:"blocks#5",pinTip:tipAt(tip),pinClock:slotTime(tip)+offset});st.pinned=null;
       record.retry.boundary={tip:Number(tip),ttl:Number(TTL),offset,pageBefore:before,pinnedAt:st.rw.pinnedAt??null,tips:c.reads.filter(x=>x.path==="/blocks/latest").map(x=>[x.label,x.slot])};
       if(name==="retry-presubmit-120"){
        reasons(v,"SENT");const post=record.retryPosts?.[0],tips=record.http.filter(x=>x.path==="/blocks/latest"&&x.slot!==undefined&&post&&x.at<=post.at);
        record.retry.boundary.attemptSlot=post?.attemptClock==null?null:slotOf(post.attemptClock);record.retry.boundary.lastTipBeforePost=tips.length?tips[tips.length-1].slot:null;
        assert(record.retry.boundary.attemptSlot===Number(TTL-120n)&&record.retry.boundary.lastTipBeforePost===Number(TTL-120n),"RETRY_BOUNDARY_SLOT");
       }else if(name==="retry-presubmit-119"){reasons(v,"EXPIRED",null);assert.equal(c.text,rc.expired,"RETRY_TEXT");assert.equal(await offerCount(),0,"NO_RETRY_BUTTON");}
       else{reasons(v,"STOPPED","stop:expired");assert.equal(c.text,rc.stopped,"RETRY_TEXT");assert.equal(await offerCount(),1,"RETRY_OFFERED_AGAIN");}
       await finish();
      }else if(name==="retry-barrier-timeout"){
       // Five provider reads held 8 s each in real time (reconciliation tip and lookup, the unbound opening tip, the prior-bound opening tip and
       // first epoch): about 40 s in all, no read over 9 s, no session over 25 s. The fresh 30 s budget from the click expires first.
       const holds={"blocks#1":8000,"lookup#1":8000,"blocks#2":8000,"blocks#4":8000,"epochs#3":8000};
       const {v,c}=await click({holds},75000);record.retry.barrier={elapsedMs:c.seenAt===null?null:c.seenAt-c.at,held:c.held,posts:record.posts.length,retryPosts:record.retryPosts??[]};
       reasons(v,"STOPPED","stop:expired");assert.equal(record.posts.length,1,"RETRY_BARRIER_NO_POST");
       assert(c.seenAt!==null&&c.seenAt-c.at>=30000&&c.seenAt-c.at<40000,"RETRY_BARRIER_FROM_CLICK");
       await until(()=>c.held.every(x=>x.until!==undefined),12000,"HOLDS_ENDED");await page.waitForTimeout(500);assert.equal(await offerCount(),1,"RETRY_OFFERED_AGAIN");
       const second=await click();assert.equal(second.v.retryReason,"SENT","RETRY_FRESH_BARRIER_PER_CLICK");await finish();
      }else if(name==="retry-post-timeout"){
       const {v,c}=await click({},80000);reasons(v,"UNKNOWN");assert.equal(c.text,unknownText,"RETRY_TEXT");
       await page.waitForTimeout(1000);assert.equal(record.posts.length,2,"NO_AUTOMATIC_RETRY");
       let w=await viewOf();for(let i=0;i<30&&!w.statusRunning;i++){await page.waitForTimeout(100);w=await viewOf();}
       assert(w.statusRunning&&await offerCount()===0,"NO_RETRY_OFFER_DURING_POLL");await finish();
      }else if(name==="retry-reload"){
       await page.evaluate(()=>sessionStorage.setItem("synthetic:throwingWallet","1"));const reloadAt=Date.now();await page.reload();await page.locator('#delegate [role="status"]').waitFor();
       await page.getByRole("button",{name:"Check status"}).waitFor({timeout:15000});await page.waitForTimeout(3000);
       assert.equal(await offerCount(),0,"NO_RETRY_AFTER_RELOAD");assert.equal(await page.getByRole("button",{name:"Check status"}).count(),1,"CHECK_STATUS_AFTER_RELOAD");
       assert.equal(await page.getByText(fixture.dismissalCopy.priorNotice,{exact:true}).count(),1,"PRIOR_NOTICE_COPY");assert.equal(await stored(),R0,"RECORD_UNCHANGED_BY_RETRY");
       assert.equal(reads(reloadAt).length,0,"NO_AUTOMATIC_READS_AFTER_RELOAD");assert.deepEqual(await walletAt(),{enableCalls:0,signCalls:0,walletReads:0,throwing:0},"ZERO_WALLET_CALLS_AFTER_RELOAD");
       await finish({reloaded:true});
      }else if(name==="retry-disconnect"){
       await page.getByRole("button",{name:"Disconnect wallet"}).click();await page.waitForTimeout(300);
       assert.equal(await statusText(),apology,"APOLOGY_KEPT");assert(await page.getByText(fixture.cancelCopies.disconnected,{exact:true}).isVisible(),"WALLET_DISCONNECTED_LINE");
       assert.equal(await offerCount(),0,"NO_RETRY_AFTER_DISCONNECT");await afterDrop();await finish();
      }else if(name==="retry-account-change"){
       await bindPublicController(page);await armPublicInput(page,"retry-wallet-switch",B);
       await page.evaluate(b=>{window.synthetic.address=window.synthetic.address.slice(0,58)+b;},B);
       await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"visible"});document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("focus"));});
       const input=await publicInput(page,"retry-wallet-switch",record);record.switchedCredential=input.observed.view.account;
       assert.equal(input.observed.view.stakeAddress,raw.stakeBech32(B),"CONNECTED_STAKE_ADDRESS_PROJECTION");
       await projectAccountDom(page,record,{...input.observed,beforeDom:input.beforeDom},"retry-wallet-switch");
       assert.equal(await offerCount(),0,"NO_RETRY_AFTER_ACCOUNT_CHANGE");await afterDrop();await finish();
      }else if(name==="retry-dispose"){
       const at=watch({holds:{"epochs#1":3000}});await page.getByRole("button",{name:rc.offer,exact:true}).click();await until(()=>st.rw.held.length>0,20000,"UNBOUND_READ_HELD");
       await page.locator('a[aria-label="easy1staking home"]').first().click();const navAt=Date.now();await page.waitForURL(origin+"/",{timeout:20000});
       await until(()=>st.rw.held[0].until!==undefined,10000,"HOLD_ENDED");await page.waitForTimeout(3000);
       record.retry.dispose={clickAt:at,navAt,posts:record.posts.length,reads:reads(navAt+1000).map(x=>x.path),held:st.rw.held};
       assert(record.posts.length===1&&record.retry.dispose.reads.length===0,"RETRY_DISPOSE_NO_POST");assert.equal(await stored(),R0,"RECORD_UNCHANGED_BY_RETRY");await finish();
      }else if(name.startsWith("retry-inflight-")){
       // Owner steer c51bf783: an admitted retry is invalidated while its signature re-verification (R8) is suspended; the late settlement changes nothing.
       await page.evaluate(()=>{window.synthetic.holdVerify=true;});const at=watch();await page.getByRole("button",{name:rc.offer,exact:true}).click();
       await page.waitForFunction(()=>window.synthetic.verifyHeldAt!==undefined,{},{timeout:30000,polling:50});
       if(name==="retry-inflight-disconnect")await page.getByRole("button",{name:"Disconnect wallet"}).click();
       else if(name==="retry-inflight-cancel")await page.getByRole("button",{name:"Cancel here"}).click();
       else{await bindPublicController(page);await armPublicInput(page,"retry-inflight-wallet-switch",B);
        await page.evaluate(b=>{window.synthetic.address=window.synthetic.address.slice(0,58)+b;},B);
        await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"visible"});document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("focus"));});
        const input=await publicInput(page,"retry-inflight-wallet-switch",record);record.switchedCredential=input.observed.view.account;
        assert.equal(input.observed.view.stakeAddress,raw.stakeBech32(B),"CONNECTED_STAKE_ADDRESS_PROJECTION");
        await projectAccountDom(page,record,{...input.observed,beforeDom:input.beforeDom},"retry-inflight-wallet-switch");
        record.retry.acquisitionPrefix=await page.evaluate(()=>({heldAt:window.synthetic.verifyHeldAt,releasedAt:window.synthetic.verifyReleasedAt??null,releaseAvailable:typeof window.synthetic.releaseVerify==="function"}));
        assert(record.retry.acquisitionPrefix.heldAt!==undefined&&record.retry.acquisitionPrefix.releasedAt===null&&record.retry.acquisitionPrefix.releaseAvailable,"INSTRUMENT_ACCOUNT_ACQUISITION_VERIFY_HELD");}
       if(name!=="retry-inflight-account-change")await page.waitForTimeout(500);record.retry.invalidatedAt=Date.now();await page.evaluate(()=>window.synthetic.releaseVerify());
       // Retained non-account sampling after release; no whole retry return or absence of later work is claimed.
       await page.waitForTimeout(2000);
       const {v,c}=await settle(at,5000);const expect={"retry-inflight-disconnect":["stop:cancel-idle",fixture.cancelCopies.idle],"retry-inflight-cancel":["stop:cancel-idle",fixture.cancelCopies.idle],
        "retry-inflight-account-change":["stop:changed","Delegation stopped before sending. Your wallet's account, network or funds changed. Reconnect to build a new review."]}[name];
       record.retry.verify=await page.evaluate(()=>({heldAt:window.synthetic.verifyHeldAt,releasedAt:window.synthetic.verifyReleasedAt??null}));
       reasons(v,"STOPPED",expect[0]);assert.equal(c.text,expect[1],"RETRY_TEXT");assert.equal(record.posts.length,1,"RETRY_INFLIGHT_NO_POST");
       assert.equal(await stored(),R0,"RECORD_UNCHANGED_BY_RETRY");assert.equal(await offerCount(),0,"NO_RETRY_AFTER_LATE_SETTLEMENT");
       if(name==="retry-inflight-disconnect")assert(await page.getByText(fixture.cancelCopies.disconnected,{exact:true}).isVisible(),"WALLET_DISCONNECTED_LINE");
       await finish();
      }else if(name==="retry-post-unknown-disconnect"){
       // Owner steer c51bf783: Disconnect while the retry POST is held; the outcome settles UNKNOWN and the capability never comes back.
       const at=watch();await page.getByRole("button",{name:rc.offer,exact:true}).click();await until(()=>st.postHeldAt!==undefined,30000,"RETRY_POST_HELD");
       await page.getByRole("button",{name:"Disconnect wallet"}).click();const {v,c}=await settle(at,15000);
       reasons(v,"UNKNOWN");assert.equal(c.text,haltUnknown,"RETRY_TEXT");assert.equal(await offerCount(),0,"NO_RETRY_AFTER_UNKNOWN_DISCONNECT");
       // The page clock moves past the poll budget; once the apology shows, the retry stays unavailable and a direct call does nothing.
       await until(()=>st.postHeldUntil!==undefined,10000,"POST_HOLD_ENDED");await clockTo(await page.evaluate(()=>Date.now())+181000);
       await page.getByText(apology,{exact:true}).waitFor({timeout:20000});await page.waitForTimeout(500);assert.equal(await offerCount(),0,"NO_RETRY_RESURRECTION");
       await testController();const callAt=Date.now();await page.evaluate(()=>window.testController.retry());await page.waitForTimeout(2000);
       assert(record.posts.length===2&&reads(callAt).filter(x=>x.path!=="/blocks/latest"&&!x.path.startsWith("/txs/")).length===0&&(await viewOf()).retryReason==="UNKNOWN","RETRY_CALL_AFTER_DROP_NO_EFFECT");
       assert.equal(await stored(),R0,"RECORD_UNCHANGED_BY_RETRY");await finish();
      }else if(name==="retry-again-after-unknown"){
       // Owner steer c51bf783: a retry ends UNKNOWN; after its status work ends the retry is offered again, and a second retry POSTs the same bytes.
       const first=await click();reasons(first.v,"UNKNOWN");await page.getByText(apology,{exact:true}).waitFor({timeout:20000});await page.waitForTimeout(500);
       assert(first.c.posts===2&&await offerCount()===1,"RETRY_OFFERED_AGAIN");const second=await click();reasons(second.v,"SENT");
       assert(record.posts.length===3&&record.posts.every(x=>x.hex===record.posts[0].hex&&x.hex===record.signatures[0].signedHex),"RETRY_IDENTICAL_BYTES");await finish();
      }else if(name==="retry-after-report"){
       // A deliberate resend supersedes the earlier report: its newer attempt clears the page latch.
       const {v}=await click();reasons(v,"SENT");
       await page.getByText(apology,{exact:true}).waitFor({timeout:15000}).catch(()=>{});await page.waitForTimeout(500);
       assert(await statusText()===apology&&(await viewOf()).reported===false,"REPORT_SUPERSEDED_BY_RESEND");
       await finish();
      }else if(name==="retry-reported-held-body"){
       // A resend's 400 is never read or classified: prompt headers and a stalled body still end UNKNOWN at once, with the lock released.
       const at=watch(),i0=(await emitted()).length;await page.getByRole("button",{name:rc.offer,exact:true}).click({timeout:15000}).catch(()=>{});
       for(const t1=Date.now();Date.now()-t1<30000&&record.posts.length<2;)await page.waitForTimeout(100);assert.equal(record.posts.length,2,"RETRY_POST_SENT");
       const {v,c}=await settle(at,10000);
       assert.equal(await page.evaluate(()=>window.synthetic.heldBodyPulls||0),0,"RETRY_400_NO_BODY_READ");
       const locks=await page.evaluate(()=>navigator.locks.query());record.retry.locksAfter=locks;assert(v.retryReason==="UNKNOWN"&&c.seenAt!==null&&locks.held.length===0,"RETRY_400_PROMPT_UNKNOWN");
       const after=(await emitted()).slice(i0);assert(await statusText()!==fixture.submitCopy.reported&&!after.some(x=>x.message===fixture.submitCopy.reported),"NOT_REPORTED_ON_RESEND");
       await page.getByText(apology,{exact:true}).waitFor({timeout:20000}).catch(()=>{});await page.waitForTimeout(500);assert.equal(await offerCount(),1,"RETRY_OFFERED_AGAIN");
       await finish();
      }else if(name==="retry-refresh-hold"){
       // A visible refresh of the same wallet with enable() held: while the wallet session is acquiring (no revision change) the resend is not offered,
       // and it returns once the same wallet is observed again. The document is hidden again at once, so the visible-only 30 s refresh starts no other one.
       const enables=await page.evaluate(()=>window.synthetic.enableCalls);await page.evaluate(()=>{window.synthetic.holdEnable=true;});
       // A conservative runner-clock bound on the hold: from just before the refresh is triggered until the release evaluation has completed.
       const boundFrom=Date.now();await page.evaluate(()=>{Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"visible"});document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("focus"));Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>"hidden"});});
       const holding=()=>page.evaluate(e=>window.synthetic.enableCalls>e&&typeof window.synthetic.releaseEnable==="function",enables);
       for(const t0=Date.now();Date.now()-t0<15000&&!await holding();)await page.waitForTimeout(100);const heldAt=Date.now();await page.waitForTimeout(500);
       {const v=await viewOf();record.refreshHold={enables,during:{holding:await holding(),resend:await offerCount(),canRetry:v.canRetry,phase:v.phase,text:await statusText()},duringBoundMs:Date.now()-boundFrom};
        assert(record.refreshHold.during.holding,"REFRESH_HELD");assert(record.refreshHold.during.resend===0&&v.canRetry===false,"NO_RETRY_DURING_REFRESH");}
       const releasedAt=Date.now();await page.evaluate(()=>{window.synthetic.holdEnable=false;window.synthetic.releaseEnable?.();});
       record.refreshHold.boundMs=Date.now()-boundFrom;record.refreshHold.heldMs=releasedAt-heldAt;
       // Past the wallet session's 10 s read deadline the session fails with a revision change and the offer cannot return: an instrument failure, never a product one.
       assert(record.refreshHold.boundMs<8000,"REFRESH_HOLD_BOUND");
       for(const t1=Date.now();Date.now()-t1<5000&&await offerCount()!==1;)await page.waitForTimeout(100);
       {const v=await viewOf();record.refreshHold.after={resend:await offerCount(),canRetry:v.canRetry,phase:v.phase,enableCalls:await page.evaluate(()=>window.synthetic.enableCalls)};
        assert(record.refreshHold.after.resend===1&&v.canRetry===true,"RETRY_OFFER_RETURNS");}
       await finish();
      }else throw Error("UNHANDLED_RETRY_CASE "+name);
     }else if(name==="check-status-after-reload"){
      await until(()=>st.lookups>=1,15000,"FIRST_TICK");await page.waitForTimeout(1000);
      await page.evaluate(()=>sessionStorage.setItem("synthetic:throwingWallet","1"));const reloadAt=Date.now();await page.reload();await page.locator('#delegate [role="status"]').waitFor();
      await page.getByRole("button",{name:"Check status"}).waitFor({timeout:15000});st.reloaded=true;await page.waitForTimeout(3000);
      record.afterReload={automaticReads:statusReads(reloadAt)};assert.equal(record.afterReload.automaticReads,0,"NO_AUTOMATIC_STATUS_ON_RELOAD");
      await page.getByRole("button",{name:"Check status"}).click();await waitTerminal(35000);await confirmedState("This stake account currently delegates to EASY1.");
      const w=await walletAt();record.afterReload.wallet=w;assert.deepEqual(w,{enableCalls:0,signCalls:0,walletReads:0,throwing:0},"ZERO_WALLET_CALLS_AFTER_RELOAD");
     }
     // Cases that act after confirmation (disconnect, reconnect, refresh, a second operation or review) check status-work wallet effects at their cutoff.
     if(!["check-status-after-reload","confirm-then-disconnect","confirm-then-refresh-failure","status-visible-refresh","confirm-then-second-operation","confirm-then-review-other-tab","dismiss-expired","dismiss-spent-elsewhere","dismiss-then-already-easy1","dismiss-reload"].includes(name)&&!name.startsWith("retry-"))assert.deepEqual(await walletAt(),baseline,"STATUS_ZERO_WALLET_CALLS");
     assert.equal(record.posts.length,fixture.expectedCounts[name].posts,"STATUS_ZERO_POST");
     const foreign=record.http.filter(x=>x.at>postAt&&x.at<=(record.statusCutoff??Infinity)&&!(x.method==="GET"&&(x.path==="/blocks/latest"||x.path.startsWith("/txs/")||x.path.startsWith("/blocks/")||x.path.startsWith("/accounts/"+account))));
     assert.deepEqual(foreign.map(x=>x.method+" "+x.path),[],"STATUS_READ_ONLY_NO_BUILD_READS");
     record.statusTrace=st.trace;
    }else{
     await page.getByText("Submitted to Blockfrost.",{exact:false}).waitFor({timeout:name==="long-consent"?45000:name==="post-reply-timely-hidden"?35000:15000});await noInvitation(page,"SUBMITTED",record);
     await page.waitForTimeout(1500); // Fixed settle window: a late duplicate dispatch is intercepted asynchronously.
     if(name==="long-consent"){record.realConsentElapsedMs=await page.evaluate(()=>window.synthetic.replyAt-window.synthetic.signAt);assert(record.realConsentElapsedMs>=31000,'CONSENT_MAY_EXCEED_30_SECONDS');}assert.equal(record.posts.length,1,"ONE_POST");assert.equal(await page.evaluate(()=>window.synthetic.submitDispatches),1,"ONE_DISPATCH");assert.equal(await page.evaluate(()=>window.synthetic.signCalls),1);const retained=await page.evaluate(()=>JSON.parse(localStorage.getItem("easy1staking:delegation-recovery")));assert.equal(retained.txId,record.signatures[0].txId);assert.equal(retained.stage,"submitted");record.recovery=retained;
     if(name==="origin-recovery"){await page.reload();await page.getByText('A prior operation is unresolved',{exact:false}).waitFor();assert.equal(await page.getByRole('button',{name:'Connect wallet'}).count(),0);assert.equal(record.posts.length,1);}
     if(name==="isolated-context"){const isolated=await browser.newContext();const p=await isolated.newPage();await p.route('**/*',route=>{const u=new URL(route.request().url());return u.origin===origin?route.continue():route.abort();});await p.goto(origin+'/pool');assert.equal(await p.evaluate(()=>localStorage.getItem('easy1staking:delegation-recovery')),null,'ORIGIN_CONTEXTS_DO_NOT_SHARE');await isolated.close();}
     const signed=record.signatures[0];assert.equal(pythonHash(signed.bodyHex),signed.txId,"INDEPENDENT_ID");assert.deepEqual(Object.keys(retained),["schemaVersion","networkId","poolId","txId","invalidHereafterSlot","inputRefs","createdAt","stage"]);
    }
    record.actual=await page.evaluate(()=>({submitDispatches:window.synthetic.submitDispatches,enableCalls:window.synthetic.enableCalls,signCalls:window.synthetic.signCalls,replyAt:window.synthetic.replyAt,attemptAt:window.synthetic.attemptAt??null,visibilityTransition:window.synthetic.visibilityTransition??null,visibility:document.visibilityState,faultAt:window.synthetic.faultAt??null,faultKind:window.synthetic.faultKind??null,retainedAtAttempt:window.synthetic.retainedAtAttempt??null,tripwires:window.synthetic.tripwires,phaseText:document.querySelector('#delegate [role="status"]')?.textContent??null}));assert.deepEqual(record.actual.tripwires,[]);assert.deepEqual(record.errors,[],"NO_PAGE_ERRORS_BEFORE_CLOSE");assert(!(await page.locator('body').innerText()).includes('SYNTHETIC_PRIVATE_CANARY'),"ERROR_REDACTION");if(["post-reply-deadline-hidden","post-reply-timely-hidden"].includes(name)){
     assert.equal(record.actual.visibility,"hidden","CONTROLLED_HIDDEN_DOCUMENT");assert.equal(record.actual.visibilityTransition?.after,"hidden");assert(record.actual.visibilityTransition.at>=record.actual.replyAt,"HIDDEN_AFTER_AUTHENTIC_REPLY");assert.equal(record.actual.signCalls,1);assert.equal(record.actual.enableCalls,5,"NO_VISIBLE_POLL_REACQUISITION");
     record.constructionSlot=Number(baseSlot);record.currentSlots=record.http.filter(x=>x.path==="/blocks/latest").map(x=>x.slot);
     if(name==="post-reply-timely-hidden"){record.realPostReplyElapsedMs=record.actual.attemptAt-record.actual.replyAt;assert(record.realPostReplyElapsedMs>=fixture.postReplyReadDelayMs*3&&record.realPostReplyElapsedMs<30000,"TIMELY_HIDDEN_EXACT_POST_WITHIN_TOTAL_BUDGET");}
    }
    if(["storage-final-loss","storage-final-replaced"].includes(name)){
     assert(Number.isFinite(record.actual.faultAt)&&record.actual.faultAt>=0&&record.actual.faultAt>=record.actual.replyAt,"INDEPENDENT_STORAGE_FAULT_OCCURRED");assert.equal(record.actual.faultKind,name,"EXACT_STORAGE_FAULT_KIND");assert.equal(record.actual.attemptAt,null,"GUARDED_STORAGE_FAULT_NO_ATTEMPT");assert.equal(record.actual.retainedAtAttempt,"not-attempted","GUARDED_STORAGE_FAULT_PRECEDES_IO");
    }
    record.passed=true;console.log("PASS actual /pool "+name);
   }catch(error){primary=error;record.failure=failureText(error);throw error;}finally{
    poolObserver?.stop();
    if(page&&!page.isClosed())try{record.oracleCleanup=await page.evaluate(()=>{const s=window.synthetic;if(!s)return null;const count=s.oracleCleanups?.length??0;for(const cleanup of s.oracleCleanups??[])cleanup();s.oracleCleanups=[];return{count,subscriptionsAndObserversRemoved:true};});}catch(error){record.errors.push("INSTRUMENT_ORACLE_CLEANUP "+failureText(error));}
    await accountObserver?.stop();
    // Settle this case's served-chunk identity reads before any verdict; an unsettled read also disqualifies.
    if(!await Promise.race([Promise.allSettled(caseReads).then(()=>true),new Promise(r=>setTimeout(()=>r(false),10000))]))record.chunkIdentityFailures.push({kind:"unsettled",reads:caseReads.length});
    if(page&&!page.isClosed()){try{record.terminal=await page.evaluate(()=>({text:document.querySelector('#delegate')?.textContent||document.body.textContent,submitDispatches:window.synthetic?.submitDispatches??null,signCalls:window.synthetic?.signCalls,tripwires:window.synthetic?.tripwires,replyAt:window.synthetic?.replyAt??null,attemptAt:window.synthetic?.attemptAt??null,enableCalls:window.synthetic?.enableCalls??null,layoutBatches:window.synthetic?.layoutBatches??null,preStyleBatches:window.synthetic?.preStyleBatches??null,probedSamples:window.synthetic?.probedSamples??null,visibility:document?.visibilityState??null,visibilityTransition:window.synthetic?.visibilityTransition??null,faultAt:window.synthetic?.faultAt??null,faultKind:window.synthetic?.faultKind??null,retainedAtAttempt:window.synthetic?.retainedAtAttempt??null}));}catch{}}
    report.chromium.pids=[...new Set([...report.chromium.pids,...descendants(process.pid).filter(pid=>pid!==server.pid&&!descendants(server.pid).includes(pid))])];
    const later=[],check=fn=>{try{fn();}catch(error){later.push(error);}};
    // Exact declared counts: page dispatches accumulate across this tab's navigations/reloads; intercepted POSTs across the whole context.
    const expected=fixture.expectedCounts[name];record.counts={expected,actual:{submitDispatches:record.terminal?.submitDispatches??null,posts:null}};
    check(()=>assert.equal(record.counts.actual.submitDispatches,expected.submitDispatches,"EXACT_DISPATCH_COUNT "+name));
    // Teardown begins: later chunk-read failures are abandoned at close, not case failures.
    closing=true;if(page&&onResponse)page.off("response",onResponse);
    // Unrouted requests must not reach the network before the context closes.
    await context.setOffline(true);await context.unrouteAll({behavior:"ignoreErrors"});
    await context.close();
    record.counts.actual.posts=record.posts.length;check(()=>assert.equal(record.counts.actual.posts,expected.posts,"EXACT_POST_COUNT "+name));
    check(()=>assert.deepEqual(record.accountEntries?.faults??[],[],"ACCOUNT_ENTRY_INSTRUMENT_HEALTHY"));
    check(()=>assert.deepEqual(record.routeHandlerErrors,[],"NO_ROUTE_HANDLER_ERRORS"));
    check(()=>assert.deepEqual(record.chunkReadErrors,[],"NO_CHUNK_READ_ERRORS"));
    check(()=>assert.deepEqual(record.errors,[],"NO_PAGE_ERRORS "+name));
    check(()=>assert(!(record.terminal?.text||'').includes('SYNTHETIC_PRIVATE_CANARY'),"REDACT_RAW_ERROR "+name));
    // Every sampled state of this case: no 360 px overflow probe fired, and every status-line text is in the enumerated set.
    const confirmedPattern=new RegExp(fixture.confirmedPattern),samples=record.layout.samples;record.layout.preStyleBatches=samples.filter(x=>!x.styled).length;record.layout.probed=samples.filter(x=>x.styled).length;
    record.layout.fired=samples.filter(x=>x.styled&&x.fired);record.layout.statusTexts=[...new Set(samples.map(x=>x.status).filter(x=>x!==null))];
    record.layout.unknownStatus=record.layout.statusTexts.filter(x=>!fixture.statusTexts.includes(x)&&!confirmedPattern.test(x));
    check(()=>assert(record.layout.probed>0,"LAYOUT_SAMPLED"));
    record.layout.phaseLag=samples.filter(x=>x.phase!==null&&x.stalePhase!==x.phase).length;{const busy=["connecting","assessing","building","review","signing","checking","submitting"];record.layout.phaseMismatches=samples.filter(x=>x.phase!==null&&(busy.includes(x.phase)!==x.cancelShown||(x.phase==="review")!==x.reviewShown)).slice(0,5);}check(()=>assert.deepEqual(record.layout.phaseMismatches,[],"PHASE_LABEL_MATCHES_DOM"));
    check(()=>assert.deepEqual(record.layout.fired,[],"LAYOUT_360"));
    check(()=>assert.deepEqual(record.layout.unknownStatus,[],"STATUS_TEXT_KNOWN"));
    // A case's first failure is its verdict; later cleanup failures never replace it.
    if(!primary&&later.length){record.passed=false;record.failure=failureText(later[0]);}
    if(later.length>(primary?0:1))record.secondaryFailures=later.slice(primary?0:1).map(failureText);
    // Chunk identity is recorded separately; it disqualifies the case (and any control run on it) without replacing a primary failure.
    const disqualified=record.chunkIdentityFailures.length>0;if(disqualified){record.passed=false;record.disqualified="SERVED_CHUNK_IDENTITY";if(!primary&&!later.length)record.failure="SERVED_CHUNK_IDENTITY_DISQUALIFIED";}
    if(!primary&&later.length)throw later[0];
    if(!primary&&disqualified)throw Error("SERVED_CHUNK_IDENTITY_DISQUALIFIED "+name);
   }
  }
  await Promise.all(pending);assert.deepEqual(report.unexpected,[]);report.passed=true;
 }catch(error){failure=error;report.failure=String(error).split("\n")[0];}
 finally{
  if(browser){await browser.close();await new Promise(r=>setTimeout(r,100));report.cleanup.chromium=report.chromium.pids.map(pid=>{try{const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8');const state=stat.slice(stat.lastIndexOf(')')+2).split(' ')[0];assert.equal(state,'Z','CHROMIUM_CHILD_RUNNING '+pid);return{pid,state:'terminal-zombie'};}catch(error){if(error.code==='ENOENT')return{pid,state:'exited'};throw error;}});}
  if(server){serverChildren=descendants(server.pid);server.kill("SIGTERM");if(server.exitCode===null)await once(server,"exit");report.cleanup.serverExit=server.exitCode;for(const pid of serverChildren){try{process.kill(pid,0);throw Error("CHILD_STILL_RUNNING "+pid);}catch(e){if(e.code!=="ESRCH")throw e;}}}
  await freePort(port);report.cleanup.portRebound=true;report.cleanup.browserClosed=true;report.cleanup.children=serverChildren;
  if(fs.existsSync(path.join(output,'server-http.jsonl')))report.serverHttp=fs.readFileSync(path.join(output,'server-http.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
  fs.writeFileSync(path.join(output,"report.json"),JSON.stringify(report,null,2));
 }
 if(failure)throw failure;console.log("FLOW_RESULT "+JSON.stringify({cases:report.cases.length,passed:report.cases.filter(c=>c.passed).length,buildId:report.buildId,port,cleanup:report.cleanup}));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
}
