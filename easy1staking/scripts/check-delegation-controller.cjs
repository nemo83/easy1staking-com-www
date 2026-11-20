#!/usr/bin/env node
"use strict";
// UI-state isolation only: synthetic owner, assessment and coordinator boundaries.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { createHash } = require("node:crypto"), { createRequire } = require("node:module");
const sha = value => createHash("sha256").update(value).digest("hex");
const root = process.argv.includes("--production-root") ? path.resolve(process.argv[process.argv.indexOf("--production-root") + 1]) : path.resolve(__dirname, ".."), source = path.join(root, "src/lib/site/delegation");
const vector = require("./fixtures/stake-builder.json").vectors[0];
const initialTime = 1596059091000 + Number(BigInt(vector.constructionSlot) - 4492800n) * 1000;
const descriptors = [], descriptorChecks = [], socketRestores = [], modules = new Map(), overrides = new Map(), publicImports = new Map();
let active, outward = 0;
function replace(object, name, descriptor) {
  const old = Object.getOwnPropertyDescriptor(object, name); descriptorChecks.push({ object, name, old }); descriptors.push(() => old ? Object.defineProperty(object, name, old) : delete object[name]);
  Object.defineProperty(object, name, { configurable: true, ...descriptor });
}
function refused(kind) { outward++; if (active) active.refused.push(kind); throw Error("REFUSED_OUTWARD_" + kind); }
function eventTarget() {
  const listeners = new Map();
  return { addEventListener(name, listener) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(listener); },
    removeEventListener(name, listener) { listeners.get(name)?.delete(listener); },
    dispatchEvent(event) { for (const f of [...listeners.get(event.type) ?? []]) f(event); },
    count() { return [...listeners.values()].reduce((n, s) => n + s.size, 0); } };
}
function schedule(callback, delay = 0) {
  assert(active, "SCHEDULER_HAS_CASE"); const id = ++active.nextTimer;
  active.timers.set(id, { callback, delay, deadline: active.now + delay }); active.scheduled.push({ id, delay, deadline: active.now + delay }); return id;
}
function clear(id) { if (active?.timers.delete(id)) active.cleared++; }
async function settle() { for (let i = 0; i < 80; i++) await Promise.resolve(); }
function deferred() {
  let resolve; const result = { promise: new Promise(r => resolve = r), done: false, release(value) { if (!result.done) { result.done = true; resolve(value); } } };
  active.deferred.push(result); return result;
}
function load(name, actual = false) {
  const file = path.resolve(source, name + ".ts");
  assert.equal(path.dirname(file), source, "PRODUCTION_MODULE_SCOPE");
  if (!modules.has(file)) {
    const original = fs.readFileSync(file, "utf8"), ts = require("typescript");
    const compiled = ts.transpileModule(original, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017, esModuleInterop: true }, reportDiagnostics: true });
    assert.equal(compiled.diagnostics.length, 0, "PRODUCTION_TRANSPILE_HEALTHY");
    const module = { exports: {}, sourceSHA256: sha(original), compiledSHA256: sha(compiled.outputText) }; modules.set(file, module);
    const localRequire = id => {
      if (id.startsWith(".")) return load(path.relative(source, path.resolve(path.dirname(file), id)));
      const resolve = createRequire(__filename), resolved = resolve.resolve(id); publicImports.set(id, { file: path.relative(root, resolved), sha256: sha(fs.readFileSync(resolved)) }); return resolve(id);
    };
    vm.runInThisContext(`(function(require,module,exports,setTimeout,clearTimeout){${compiled.outputText}\n})`, { filename: file })(localRequire, module, module.exports, schedule, clear);
  }
  const result = modules.get(file).exports; return actual || !overrides.has(name) ? result : overrides.get(name)(result);
}
let walletModule, coordinationModule, controller, raw, messages;
function assessment(status = "ready", code = null) {
  if (status === "refused") return { status, code, message: "Synthetic assessment" };
  const now = active.now, slot = BigInt(vector.constructionSlot), tip = { slot, hash: "aa".repeat(32), epoch: 664n, observedAt: now };
  const input = { txId: vector.inputId, index: 0n, addressHex: vector.addressHex, lovelace: BigInt(vector.funding), assets: {}, datum: null, referenceScript: null };
  const context = { networkId: 1, revision: active.owner.getState().revision, changeAddressHex: vector.addressHex, stakeKeyHash: vector.stakeKeyHash, bindingObservedAt: now,
    registration: "registered", currentPoolHash: null, registrationObservedAt: now, constructionTip: { ...tip }, currentTip: { ...tip },
    slotConfig: { zeroTime: 1596059091000n, zeroSlot: 4492800n, slotLength: 1000 },
    parameters: { identity: "b1848e36b120c1f2276f0435482d2dfa6e6ac15445faef6612012a054641d57a", epoch: 664n, observedAt: now,
      minFeeCoefficient: 44n, minFeeConstant: 155381n, stakeDeposit: 2000000n, coinsPerUTxOByte: 4310n, maxTxSize: 16384n, maxValueSize: 5000n },
    wallet: { complete: true, observedAt: now, utxos: [input] }, provider: { observedAt: now, utxos: [{ ...input, unspent: true }] }, now };
  return { status, context, provenance: { observedAt: now, requests: 0, currentTip: tip, identity: { semantics: "synthetic", eligibility: "synthetic" } }, display: { stakeBalance: "100000000" } };
}
function syntheticOwner() {
  let state = { phase: "disconnected", walletId: null, revision: 0, observation: null, error: null }, disposed = false;
  const listeners = new Set();
  const update = patch => { state = { ...state, ...patch }; for (const f of [...listeners]) f(); };
  function acquire() { update({ phase: "acquiring", observation: null }); }
  function observed(patch = {}) {
    const binding = active.binding ?? { networkId: 1, changeAddressHex: vector.addressHex, stakeKeyHash: vector.stakeKeyHash, rewardAddresses: [] };
    update({ phase: "observed", error: null, observation: { binding, inputs: { complete: true, utxos: [] }, bindingObservedAt: active.now, rewardsObservedAt: active.now, inputsObservedAt: active.now, finalBindingObservedAt: active.now }, ...patch });
  }
  async function read(connect, id) {
    if (connect) update({ walletId: id, revision: state.revision + 1 }); acquire(); active.walletReads++;
    if (active.walletHold) await active.walletHold.promise;
    if (disposed || state.walletId === null) return;
    if (active.walletError) { update({ phase: "failed", error: active.walletError, observation: null, revision: state.revision + 1 }); return; }
    active.onRead?.(); observed();
  }
  const owner = { getState: () => state, hasCurrentHandle: () => state.phase === "observed", connect: id => read(true, id), recheck: () => read(false),
    acquire, observed, revision() { acquire(); update({ revision: state.revision + 1 }); observed(); }, update,
    subscribe(f) { listeners.add(f); return () => listeners.delete(f); }, attachBrowser() {},
    async requestSignature() { active.signatures++; throw new walletModule.WalletSignatureError("DECLINED"); },
    signatureReceipt() { throw Error("UNEXPECTED_RECEIPT"); },
    disconnect() { update({ phase: "disconnected", walletId: null, observation: null, revision: state.revision + 1 }); },
    dispose() { disposed = true; owner.disconnect(); listeners.clear(); }, listenerCount: () => listeners.size };
  return owner;
}
function syntheticCoordinator() {
  const absent = () => ({ status: "absent", txId: null, record: null, persisted: null });
  let state = absent(), generation = 0;
  return { getState: () => state, absent() { state = absent(); }, pending() { state = { status: "pending", txId: "ab".repeat(32), record: { txId: "ab".repeat(32) }, persisted: false }; },
    async withNewOperation(callback) { if (active.newError) throw new coordinationModule.CoordinationError(active.newError); return callback({}); }, assertActive() {},
    async withRecoveryOperation(_id, callback) {
      if (active.statusHold) await active.statusHold.promise;
      if (active.statusError) throw new coordinationModule.CoordinationError(active.statusError); return callback({});
    }, beginStatus: () => ++generation, endStatus() {}, resolutionIssuer: () => () => { throw Error("UNEXPECTED_RESOLUTION"); },
    recoveryRecord() { return state.record; }, dispose() {} };
}
function harness() {
  const h = active = { now: initialTime, nextTimer: 0, timers: new Map(), scheduled: [], fired: [], cleared: 0, refused: [], deferred: [], controllers: [], emitted: [], walletReads: 0, sources: 0, signatures: 0,
    result: () => assessment(), binding: null, onRead: null, frames: [], walletHold: null, walletError: null, statusHold: null, statusError: null, newError: null };
  h.owner = syntheticOwner(); h.coordinator = syntheticCoordinator();
  h.c = controller.createDelegationController("synthetic-not-a-credential"); h.controllers.push(h.c);
  h.unsubscribe = h.c.subscribe(() => { const view = h.c.getView(); h.emitted.push(view); h.frames.push({ view, ownerPhase: h.owner.getState().phase, ownerRevision: h.owner.getState().revision }); });
  h.fire = async delay => {
    const timer = [...h.timers].find(([, x]) => x.delay === delay); assert(timer, "ACTUAL_CALLBACK_REGISTERED_" + delay);
    const [id, task] = timer; h.timers.delete(id); h.now = Math.max(h.now, task.deadline); h.fired.push({ id, delay: task.delay, deadline: task.deadline }); task.callback(); await settle();
  };
  h.connect = async result => { if (result) h.result = () => result; await h.c.connect("synthetic"); await settle(); };
  h.holdSource = () => { const d = deferred(); h.result = () => d.promise; return d; };
  h.exact = () => { const v = h.c.getView(); return { phase: v.phase, message: v.message, failureReason: v.failureReason, canReassess: v.canReassess }; };
  h.grace = async expected => {
    const address = h.c.getView().stakeAddress; assert(address, "INITIAL_PERSONAL_PROJECTION"); h.owner.acquire(); h.now += 9999;
    assert.equal(h.c.getView().stakeAddress, address, "NONPERSONAL_UNDER_GRACE_ADDRESS_CONTINUITY"); assert.deepEqual(h.exact(), expected, "UNDER_GRACE_EXACT_STATE");
    await h.fire(10000); assert.equal(h.c.getView().stakeAddress, null, "EXPIRED_PROJECTION_REMOVED"); return address;
  };
  return h;
}
const cases = [];
function test(name, body, expectedRefused = 0) { assert(!cases.some(c => c.name === name)); cases.push({ name, body, expectedRefused }); }
test("outward-refusal-instrument", async () => { assert.throws(() => globalThis.fetch("https://refused.invalid"), /REFUSED_OUTWARD_fetch/); }, 1);
test("normal-two-acquisition-cycles", async h => {
  await h.connect(); const before = h.exact(), address = h.c.getView().stakeAddress, reads = h.sources;
  for (let i = 0; i < 2; i++) { h.owner.acquire(); h.now += 100; assert.equal(h.c.getView().stakeAddress, address); assert.deepEqual(h.exact(), before); h.owner.observed(); assert.deepEqual(h.exact(), before); }
  assert.equal(h.sources, reads, "REFRESH_ZERO_ASSESSMENTS");
});
for (const mode of ["ready", "already-EASY1", "unavailable"]) test("exact-grace-return-" + mode, async h => {
  await h.connect(mode === "unavailable" ? assessment("refused", "TRANSPORT") : assessment(mode)); const expected = h.exact(), reads = h.sources;
  await h.grace(expected); assert.equal(h.c.getView().phase, "waiting"); h.owner.observed();
  assert.deepEqual(h.exact(), expected, "EXACT_PERSONAL_PHASE_MESSAGE_REASON_RESTORED"); assert.equal(h.sources, reads, "GRACE_RETURN_ZERO_ASSESSMENTS");
});
for (const code of ["NO_FUNDS", "INELIGIBLE"]) test("hard-preservation-" + code, async h => {
  await h.connect(assessment("refused", code)); const expected = h.exact(); assert.equal(expected.phase, "refused"); assert.equal(expected.canReassess, false);
  await h.grace(expected); assert.deepEqual(h.exact(), expected, "HARD_REFUSAL_EXPIRY_EXACT"); h.owner.observed(); assert.deepEqual(h.exact(), expected, "HARD_REFUSAL_RETURN_EXACT");
});
test("guarded-source-stop-preservation", async h => {
  await h.connect(); h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare(); const expected = h.exact();
  assert.equal(expected.failureReason, "source:TRANSPORT"); assert.equal(expected.canReassess, false);
  await h.grace(expected); assert.deepEqual(h.exact(), expected, "GUARDED_REFUSAL_EXPIRY_EXACT"); h.owner.observed(); assert.deepEqual(h.exact(), expected, "GUARDED_REFUSAL_RETURN_EXACT");
});
test("signature-declined-preservation", async h => {
  await h.connect(); const preparing = h.c.prepare(); await settle(); assert.equal(h.c.getView().phase, "review", "REAL_BUILDER_REVIEW_REACHED");
  h.c.approve(h.c.getView().review); await preparing; assert.equal(h.signatures, 1); const expected = h.exact(); assert.equal(expected.failureReason, "signature:DECLINED");
  await h.grace(expected); assert.deepEqual(h.exact(), expected, "SIGNATURE_REFUSAL_EXPIRY_EXACT"); h.owner.observed(); assert.deepEqual(h.exact(), expected, "SIGNATURE_REFUSAL_RETURN_EXACT");
});
test("armed-ready-current-refusal-at-expiry", async h => {
  await h.connect(); h.owner.acquire(); h.newError = "BUSY"; await h.c.prepare(); const expected = h.exact(); assert.equal(expected.failureReason, "coordination:BUSY");
  await h.fire(10000); assert.deepEqual(h.exact(), expected, "CURRENT_REFUSAL_AT_EXPIRY_PRESERVED"); h.owner.observed(); assert.deepEqual(h.exact(), expected);
});
for (const action of ["cancel", "disconnect", "revision", "connect-review"]) test("snapshot-invalidated-" + action, async h => {
  await h.connect(); h.owner.acquire(); await h.fire(10000); assert.equal(h.c.getView().phase, "waiting");
  if (action === "cancel") h.c.cancel();
  else if (action === "disconnect") h.c.disconnect();
  else if (action === "revision") h.owner.revision();
  else { await h.c.connect("successor"); void h.c.prepare(); await settle(); assert.equal(h.c.getView().phase, "review"); }
  const expected = h.exact(); h.owner.observed(); assert.deepEqual(h.exact(), expected, "LATER_STATE_CANNOT_REVIVE_SNAPSHOT");
});
for (const [name, error] of [["changed", "LOST"], ["check-later", "BUSY"]]) test("result-status-revision-" + name, async h => {
  await h.connect(); h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare();
  h.coordinator.pending(); h.statusHold = deferred(); h.statusError = error; await h.c.checkStatus(); await settle(); assert(h.c.getView().statusRunning);
  h.owner.revision(); h.coordinator.absent(); h.statusHold.release(); await settle(); assert.equal(h.c.getView().phase, name, "PUBLIC_STATUS_RESULT_REACHED");
  const expected = h.exact(); await h.grace(expected); assert.deepEqual(h.exact(), expected, "RESULT_EXPIRY_EXACT"); h.owner.observed(); assert.deepEqual(h.exact(), expected, "RESULT_RETURN_EXACT");
  h.owner.acquire(); h.owner.observed(); assert.deepEqual(h.exact(), expected, "RESULT_NEXT_REFRESH_EXACT");
});
for (const kind of ["connect", "deliberate"]) for (const mode of ["callback-present", "callback-absent", "passed-without-callback", "restart"]) test(kind + "-replacement-" + mode, async h => {
  if (kind === "deliberate") await h.connect(assessment("refused", "TRANSPORT"));
  const d = h.holdSource(), pending = kind === "connect" ? h.c.connect("synthetic") : h.c.reassess(); await settle(); const before = h.sources;
  assert.equal(h.c.getView().phase, "assessing", "SOURCE_STAGE_REACHED");
  if (mode.startsWith("callback")) { await h.fire(35000); if (mode === "callback-absent") h.owner.acquire(); else h.owner.observed(); }
  else { h.owner.observed(); if (mode === "passed-without-callback") h.now += 35001; }
  h.result = () => assessment("already-EASY1"); d.release(assessment()); await pending; await settle();
  if (mode === "restart") { assert.equal(h.c.getView().phase, "already-EASY1", "OWNED_REPLACEMENT_RESTART"); assert.equal(h.sources, before + 1); }
  else {
    assert.equal(h.c.getView().phase, mode === "callback-absent" ? "waiting" : "unavailable", "EXPIRED_REPLACEMENT_SHARED_FALLBACK");
    assert.equal(h.c.getView().failureReason, null, "REPLACEMENT_NOT_WALLET_FAILURE"); assert.equal(h.sources, before, "EXPIRED_NO_RESTART");
    if (mode === "callback-absent") { assert.equal(h.c.getView().canReassess, false); h.owner.observed(); }
    assert.equal(h.c.getView().canReassess, true, "FALLBACK_OBSERVATION_ACTIONABLE");
  }
});
test("genuine-provider-refusal-no-restart", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); const before = h.sources; await h.c.reassess();
  assert.equal(h.sources, before + 1); assert.equal(h.c.getView().phase, "refused"); assert.equal(h.c.getView().failureReason, "source:TRANSPORT"); assert.equal(h.c.getView().canReassess, false);
});
for (const error of ["REFUSED", "UNSUPPORTED"]) test("genuine-connect-" + error, async h => {
  h.walletError = error; await h.connect(); assert.equal(h.c.getView().phase, "refused"); assert.equal(h.c.getView().failureReason, "wallet:" + error); assert.equal(h.sources, 0);
});
test("genuine-owner-failed", async h => { await h.connect(); h.owner.update({ phase: "failed", observation: null, error: "REFUSED", revision: 2 }); assert.equal(h.c.getView().phase, "refused"); assert.equal(h.c.getView().message, "The wallet changed or became unavailable. Reconnect to assess again."); });
for (const kind of ["connect", "deliberate"]) for (const stage of ["wallet", "source"]) test(kind + "-disconnect-" + stage, async h => {
  if (kind === "deliberate") await h.connect(assessment("refused", "TRANSPORT"));
  const d = stage === "wallet" ? h.walletHold = deferred() : h.holdSource();
  const pending = kind === "connect" ? h.c.connect("synthetic") : h.c.reassess(); await settle();
  const offset = h.emitted.length; h.c.disconnect(); const v = h.c.getView();
  assert.equal(v.failureReason, "stop:cancel-" + (stage === "wallet" ? "open" : "idle"), "DISCONNECT_PRESERVES_OWNED_STOP_REASON");
  assert.equal(v.walletDisconnected, true, "DISCONNECT_LINE_FLAG"); assert.equal(v.walletId, null);
  assert(!h.emitted.slice(offset).some(v => v.phase === "unavailable" || v.message === "Not available"), "DISCONNECT_NO_TRANSIENT_POLICY");
  const expected = h.exact(); d.release(assessment()); await pending; await settle(); assert.deepEqual(h.exact(), expected, "DISCONNECTED_LATE_REPLY_CANNOT_PUBLISH");
});
for (const action of ["cancel", "dispose"]) test("late-source-cleanup-" + action, async h => {
  const d = h.holdSource(), pending = h.c.connect("synthetic"); await settle(); h.c[action](); const expected = h.exact(), emitted = h.emitted.length;
  d.release(assessment()); await pending; await settle(); assert.deepEqual(h.exact(), expected, "CANCELLED_LATE_REPLY_CANNOT_PUBLISH");
  if (action === "dispose") assert.equal(h.emitted.length, emitted, "DISPOSED_NO_LATE_EMIT");
});
function relevantStorage() { window.dispatchEvent({ type: "storage", key: coordinationModule.DELEGATION_RECORD_KEY }); }
function bindCredential(h, credential) { h.binding = { networkId: 1, changeAddressHex: vector.addressHex.slice(0, 58) + credential, stakeKeyHash: credential, rewardAddresses: [] }; }
function policyView(h, action, label) {
  const v = h.c.getView(); assert.equal(v.phase, "unavailable", label); assert.equal(v.message, "Not available", label + "_MESSAGE");
  assert.equal(v.failureReason, null, label + "_REASON"); assert.equal(v.stakeBalance, null, label + "_BALANCE"); assert.equal(v.stakingStatus, null, label + "_STATUS");
  assert.equal(v.canReassess, action, label + "_ACTION");
}
function observedPolicyFrames(h, offset, credential) {
  const frames = h.frames.slice(offset), observed = frames.filter(f => f.ownerPhase === "observed"); assert(observed.length > 0, "PENDING_OBSERVED_SUCCESSOR_REACHED");
  for (const f of frames) {
    if (f.ownerPhase === "acquiring" && f.ownerRevision === h.owner.getState().revision) assert.equal(f.view.stakeAddress, null, "ACQUIRING_NO_NEW_CREDENTIAL_ATTRIBUTION");
    else if (f.ownerPhase === "observed") {
      assert.equal(f.view.account, credential, "PENDING_CURRENT_CREDENTIAL"); assert.equal(f.view.stakeAddress, raw.stakeBech32(credential), "PENDING_CURRENT_ADDRESS");
      assert.equal(f.view.phase, "unavailable", "PENDING_NO_STALE_PERSONAL_PHASE"); assert.equal(f.view.message, "Not available", "PENDING_NO_STALE_PERSONAL_MESSAGE");
      assert.equal(f.view.failureReason, null); assert.equal(f.view.stakingStatus, null); assert.equal(f.view.stakeBalance, null); assert.equal(f.view.canReassess, false);
    }
  }
}
for (const [name, initial, changed] of [["pending-revision-EASY1-changed", "already-EASY1", true], ["pending-revision-ready-same", "ready", false]]) test(name, async h => {
  await h.connect(assessment(initial)); const sources = h.sources, reads = h.walletReads; h.coordinator.pending();
  const credential = changed ? "22".repeat(28) : vector.stakeKeyHash; if (changed) bindCredential(h, credential);
  const offset = h.frames.length; h.owner.revision(); observedPolicyFrames(h, offset, credential); policyView(h, false, "PENDING_POLICY_CURRENT");
  h.coordinator.absent(); relevantStorage(); policyView(h, true, "PENDING_CLEAR_IMMEDIATE_WITHOUT_REFRESH");
  assert.equal(h.sources, sources, "PENDING_ZERO_ASSESSMENTS"); assert.equal(h.walletReads, reads, "PENDING_ZERO_WALLET_READS");
});
test("pending-policy-clear-during-acquisition", async h => {
  await h.connect(); h.coordinator.pending(); h.owner.revision(); policyView(h, false, "PENDING_POLICY_BEFORE_ACQUISITION");
  const sources = h.sources, reads = h.walletReads; h.owner.acquire(); h.coordinator.absent(); relevantStorage(); assert.equal(h.c.getView().phase, "waiting");
  h.owner.observed(); policyView(h, true, "PENDING_CLEAR_OBSERVED_RETURN_ACTIONABLE"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
test("pending-revision-from-grace-waiting", async h => {
  await h.connect(); h.owner.acquire(); await h.fire(10000); assert.equal(h.c.getView().phase, "waiting");
  const sources = h.sources, reads = h.walletReads; h.coordinator.pending(); bindCredential(h, "22".repeat(28));
  const offset = h.frames.length; h.owner.revision(); observedPolicyFrames(h, offset, "22".repeat(28)); policyView(h, false, "GRACE_WAITING_PENDING_SUCCESSOR_POLICY");
  h.coordinator.absent(); relevantStorage(); policyView(h, true, "GRACE_WAITING_CLEAR_IMMEDIATE"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
test("absent-revision-changed-reconciles", async h => {
  await h.connect(assessment("already-EASY1")); const sources = h.sources, reads = h.walletReads; bindCredential(h, "22".repeat(28));
  const offset = h.emitted.length; h.result = () => assessment(); h.owner.revision(); await settle(); const v = h.c.getView();
  assert.equal(h.emitted.slice(offset).filter(v => v.phase === "reconciling").length, 1, "ABSENT_CHANGED_ONE_AUTOMATIC_GROUP");
  assert.equal(h.sources, sources + 1, "ABSENT_CHANGED_ONE_AUTOMATIC_SOURCE"); assert.equal(h.walletReads, reads, "AUTOMATIC_NO_WALLET_RECHECK");
  assert.equal(v.account, "22".repeat(28)); assert.equal(v.stakeAddress, raw.stakeBech32("22".repeat(28))); assert.equal(v.phase, "ready", "ABSENT_CHANGED_CURRENT_SUMMARY");
  assert.equal(v.stakingStatus, "undelegated"); assert.equal(v.stakeBalance, "100000000"); h.owner.acquire(); h.owner.observed(); await settle(); assert.equal(h.sources, sources + 1, "ONE_ACCEPTED_REVISION_COMPLETION");
});
test("exact-grace-return-outdated-policy", async h => {
  await h.connect(); h.owner.revision(); policyView(h, true, "OUTDATED_POLICY_REACHED"); const expected = h.exact(), sources = h.sources;
  await h.grace(expected); h.owner.observed(); assert.deepEqual(h.exact(), expected, "EXACT_OUTDATED_SNAPSHOT_RESTORED"); assert.equal(h.sources, sources);
});
test("previous-retired-deliberate-revision-cancel-refresh", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); h.onRead = () => h.owner.revision(); const d = h.holdSource(), pending = h.c.reassess(); await settle();
  assert.equal(h.c.getView().phase, "assessing"); h.c.cancel(); const expected = h.exact(); assert.equal(expected.failureReason, "stop:cancel-idle");
  d.release(assessment()); await pending; h.onRead = null; h.owner.acquire(); h.owner.observed();
  assert.deepEqual(h.exact(), expected, "BUSY_RETIRED_PREVIOUS_CANNOT_OVERWRITE_STOP");
});
test("snapshot-invalidated-storage-reentry", async h => {
  await h.connect(assessment("refused", "TRANSPORT")); const sources = h.sources; assert.equal(h.c.getView().failureReason, "source:TRANSPORT");
  h.owner.acquire(); await h.fire(10000); relevantStorage(); assert.equal(h.c.getView().phase, "waiting"); assert.equal(h.c.getView().failureReason, null);
  h.owner.observed(); policyView(h, true, "STORAGE_REENTRY_OUTDATED_NULL_REASON"); assert.equal(h.sources, sources);
});
for (const code of ["NO_FUNDS", "INELIGIBLE"]) test("pending-revision-hard-" + code, async h => {
  await h.connect(assessment("refused", code)); const expected = h.exact(), sources = h.sources, reads = h.walletReads;
  h.coordinator.pending(); h.owner.revision(); assert.deepEqual(h.exact(), expected, "PENDING_HARD_EXACT"); h.coordinator.absent(); relevantStorage();
  assert.deepEqual(h.exact(), expected, "PENDING_CLEAR_HARD_EXACT"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
for (const mode of ["guarded-source-stop", "stop"]) test("pending-revision-" + mode, async h => {
  await h.connect(); if (mode === "stop") h.c.cancel(); else { h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare(); }
  const expected = h.exact(), sources = h.sources, reads = h.walletReads; assert.equal(expected.phase, "refused"); assert.equal(expected.canReassess, false);
  h.coordinator.pending(); h.owner.revision(); assert.deepEqual(h.exact(), expected, "PENDING_GUARDED_STOP_EXACT"); h.coordinator.absent(); relevantStorage();
  assert.deepEqual(h.exact(), expected, "PENDING_CLEAR_GUARDED_STOP_EXACT"); assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
for (const [name, error] of [["changed", "LOST"], ["check-later", "BUSY"]]) test("pending-revision-result-" + name, async h => {
  await h.connect(); h.result = () => assessment("refused", "TRANSPORT"); await h.c.prepare(); h.coordinator.pending(); h.statusError = error;
  await h.c.checkStatus(); await settle(); assert.equal(h.c.getView().phase, name); const expected = h.exact(), sources = h.sources, reads = h.walletReads;
  h.owner.revision(); assert.deepEqual(h.exact(), expected, "PENDING_RESULT_EXACT"); h.coordinator.absent(); relevantStorage(); assert.deepEqual(h.exact(), expected, "PENDING_CLEAR_RESULT_EXACT");
  assert.equal(h.sources, sources); assert.equal(h.walletReads, reads);
});
async function main() {
  assert.equal(process.version, "v24.22.1");
  const report = { registered: cases.map(c => c.name), executed: [], passed: [], failed: [], cases: [], overriddenModules: ["wallet-session", "chain-context", "coordination"], evidenceScope: "Controller UI-state transitions at controlled callbacks; no wallet/provider/ledger/financial/wall-time proof." };
  console.log("CONTROLLER_MANIFEST " + JSON.stringify(cases.map(({ name, expectedRefused }) => ({ name, expectedRefused }))));
  try {
    replace(Date, "now", { value: () => active?.now ?? initialTime, writable: true });
    replace(globalThis, "fetch", { value: () => refused("fetch"), writable: true });
    for (const name of ["WebSocket", "EventSource", "XMLHttpRequest"]) replace(globalThis, name, { value: function () { refused(name); }, writable: true });
    for (const name of ["cardano", "localStorage", "sessionStorage"]) replace(globalThis, name, { get: () => refused(name) });
    const window = eventTarget(), document = eventTarget(); window.location = { origin: "http://controller.invalid" }; window.fetch = () => refused("window.fetch");
    for (const name of ["cardano", "localStorage", "sessionStorage"]) Object.defineProperty(window, name, { get: () => refused("window." + name) });
    replace(globalThis, "window", { value: window, writable: true }); replace(globalThis, "document", { value: document, writable: true });
    replace(globalThis, "navigator", { get: () => refused("navigator") });
    for (const module of [require("node:net"), require("node:tls"), require("node:http"), require("node:https"), require("node:dgram")]) for (const method of ["connect", "createConnection", "request", "get", "createSocket"]) if (typeof module[method] === "function") {
      const descriptor = Object.getOwnPropertyDescriptor(module, method); Object.defineProperty(module, method, { ...descriptor, value: () => refused("socket." + method) }); socketRestores.push(() => Object.defineProperty(module, method, descriptor));
    }
    walletModule = load("wallet-session", true); coordinationModule = load("coordination", true); load("chain-context", true);
    overrides.set("wallet-session", actual => ({ ...actual, createWalletSession: () => active.owner }));
    overrides.set("coordination", actual => ({ ...actual, createDelegationCoordinator: () => active.coordinator }));
    overrides.set("chain-context", actual => ({ ...actual, assessChainContext: (...args) => { active.sources++; return active.result(...args); } }));
    controller = load("controller"); raw = load("source-cbor"); messages = load("messages");
    assert.equal(typeof raw.stakeBech32, "function"); assert.equal(typeof messages.failureMessage, "function");
    for (const entry of cases) {
      report.executed.push(entry.name); const h = harness(); let failure = null;
      try { await settle(); await entry.body(h); } catch (error) { failure = { name: error.name, message: error.message, stack: error.stack }; }
      finally {
        try {
          for (const d of h.deferred) d.release(assessment("refused", "CANCELLED")); await settle(); h.unsubscribe(); for (const c of h.controllers) c.dispose(); await settle();
          assert.equal(h.refused.length, entry.expectedRefused, "EXACT_EXPECTED_REFUSED_OUTWARD_COUNT");
          assert.equal(h.owner.listenerCount(), 0, "OWNER_LISTENERS_RELEASED"); assert.equal(window.count(), 0, "WINDOW_LISTENERS_RELEASED"); assert.equal(document.count(), 0, "DOCUMENT_LISTENERS_RELEASED");
          assert.equal(h.timers.size, 0, "ALL_ACTUAL_CALLBACKS_RELEASED"); assert(h.deferred.every(d => d.done), "ALL_DEFERRED_RELEASED");
        } catch (error) { failure ??= { name: error.name, message: error.message, stack: error.stack }; }
      }
      const result = { name: entry.name, passed: failure === null, failure, expectedRefused: entry.expectedRefused, actualRefused: h.refused.length, sources: h.sources, signatures: h.signatures,
        timers: { scheduled: h.scheduled, fired: h.fired, cleared: h.cleared, remaining: h.timers.size }, cleanup: { deferredReleased: h.deferred.every(d => d.done), ownerListeners: h.owner.listenerCount(), windowListeners: window.count(), documentListeners: document.count() } };
      result.identity = { controllerSHA256: modules.get(path.join(source, "controller.ts")).sourceSHA256, testSHA256: sha(fs.readFileSync(__filename)),
        loaderSHA256: sha(fs.readFileSync(path.join(__dirname, "lib/load-delegation-source.cjs"))), lockSHA256: sha(fs.readFileSync(path.join(root, "package-lock.json"))),
        production: [...modules].map(([file, m]) => ({ file: path.relative(root, file), sourceSHA256: m.sourceSHA256, compiledSHA256: m.compiledSHA256 })) };
      report.cases.push(result); report[failure ? "failed" : "passed"].push(entry.name); console.log((failure ? "FAIL " : "PASS ") + entry.name + (failure ? " " + failure.message : "")); active = undefined;
    }
    assert(report.executed.length > 0); assert.deepEqual(report.executed, report.registered, "EXACT_EXECUTED_CASE_MANIFEST"); assert.equal(outward, report.cases.reduce((n, c) => n + c.expectedRefused, 0), "TOTAL_EXPECTED_OUTWARD");
    report.identity = { node: process.version, testSHA256: sha(fs.readFileSync(__filename)), loaderSHA256: sha(fs.readFileSync(path.join(__dirname, "lib/load-delegation-source.cjs"))),
      lockSHA256: sha(fs.readFileSync(path.join(root, "package-lock.json"))), fixtureSHA256: sha(fs.readFileSync(path.join(__dirname, "fixtures/stake-builder.json"))),
      production: [...modules].map(([file, m]) => { assert.match(m.sourceSHA256, /^[0-9a-f]{64}$/); assert.match(m.compiledSHA256, /^[0-9a-f]{64}$/); return { file: path.relative(root, file), sourceSHA256: m.sourceSHA256, compiledSHA256: m.compiledSHA256 }; }), publicImports: [...publicImports].map(([id, identity]) => ({ id, ...identity })) };
    report.outward = outward; report.counts = { registered: report.registered.length, executed: report.executed.length, passed: report.passed.length, failed: report.failed.length };
    if (report.failed.length) process.exitCode = 1;
  } finally {
    socketRestores.reverse().forEach(restore => restore()); descriptors.reverse().forEach(restore => restore());
    for (const { object, name, old } of descriptorChecks) assert.deepEqual(Object.getOwnPropertyDescriptor(object, name), old, "EXACT_GLOBAL_DESCRIPTOR_RESTORED_" + name);
    modules.clear(); overrides.clear(); report.cleanup = { descriptorsRestored: true, loaderClosed: true };
    console.log("CONTROLLER_RESULT " + JSON.stringify(report));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
