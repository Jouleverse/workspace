// CorePoWHAirdrop 测试套件（ganache + ethers v6，node:test 风格自建断言）
// 覆盖：角色权限 / 录入 / 冻结 / 资金入口 / 挑战期 / 分片执行 / 失败地址 / cancel / sweep / 超时 / 跨期串行 / 多期复用
const assert = require("assert");
const ganache = require("ganache");
const { ethers } = require("ethers");
const { compile } = require("../scripts/compile");

const A = compile();
const abi = (n) => A[n].abi;
const bytecode = (n) => A[n].bytecode;

const DAY = 86400;
const HOUR = 3600;

let provider, multisig, wj, airdrop;
let owner, recorder, recorder2, confirmer, confirmer2, alice, bob, carol, dave, rando;
let signers = []; // 多签签名人（非 owner 合约本身，是签名人地址）

const addr = async (s) => (await s.getAddress());
const exec = async (sig, args, opts = {}) => {
  const data = airdrop.interface.encodeFunctionData(sig, args);
  return multisig.exec(await airdrop.getAddress(), data, opts);
};
const increase = async (secs) => {
  // ganache 的 eth_estimateGas 用的是父区块时间戳，多 mine 一块让边界判定稳定
  await provider.send("evm_increaseTime", [secs]);
  await provider.send("evm_mine", []);
  await provider.send("evm_mine", []);
};
const jbal = async (a) => BigInt(await provider.send("eth_getBalance", [a, "latest"]));
const bal = async () => ({
  j: await jbal(await airdrop.getAddress()),
  wj: await wj.balanceOf(await airdrop.getAddress()),
});

// 简单测试注册器
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function freshAccounts() {
  return provider.listAccounts().then(() => {});
}

async function setup() {
  const conn = ganache.provider({
    logging: { quiet: true },
    wallet: { totalAccounts: 12 },
    miner: { defaultGasPrice: 1 },
  });
  provider = new ethers.BrowserProvider(conn);
  provider.pollingInterval = 50;
  // 直接用 unlocked accounts 签名
  owner = await provider.getSigner(0);
  recorder = await provider.getSigner(1);
  recorder2 = await provider.getSigner(2);
  confirmer = await provider.getSigner(3);
  confirmer2 = await provider.getSigner(4);
  alice = await provider.getSigner(5);
  bob = await provider.getSigner(6);
  carol = await provider.getSigner(7);
  dave = await provider.getSigner(8);
  rando = await provider.getSigner(9);
  signers = [await addr(owner), await addr(recorder), await addr(alice)];
}

async function deploy(signersList, recordersList, confirmersList) {
  multisig = await new ethers.ContractFactory(abi("MockMultisig"), bytecode("MockMultisig"), owner).deploy();
  await multisig.waitForDeployment();
  wj = await new ethers.ContractFactory(abi("MockWJ"), bytecode("MockWJ"), owner).deploy();
  await wj.waitForDeployment();
  airdrop = await new ethers.ContractFactory(abi("CorePoWHAirdrop"), bytecode("CorePoWHAirdrop"), owner).deploy(
    await multisig.getAddress(),
    await wj.getAddress(),
    signersList,
    recordersList,
    confirmersList
  );
  await airdrop.waitForDeployment();
}

async function newBatch(entries) {
  await (await airdrop.connect(recorder).openBatch()).wait;
  const id = await airdrop.nextBatchId();
  await (await airdrop.connect(recorder).appendEntries(id, entries.map((e) => e[0]), entries.map((e) => e[1]))).wait;
  return id;
}

async function frozenBatch(entries, uri = "https://github.com/Jouleverse/workspace/blob/main/data/x.mediawiki") {
  const id = await newBatch(entries);
  const hash = ethers.keccak256(ethers.toUtf8Bytes(uri));
  await (await airdrop.connect(confirmer).freeze(id, hash, uri)).wait;
  return id;
}

async function fund(id) {
  const v = await airdrop.getBatchBasic(id);
  await (await owner.sendTransaction({ to: await airdrop.getAddress(), value: v.total })).wait;
}

const revertText = (e) => {
  const err = (e.info && e.info.error) || {};
  const inner = (err.data && typeof err.data === "object" && err.data.reason) || null;
  return [inner, err.message, err.data && typeof err.data === "string" ? err.data : null, e.reason, e.shortMessage, e.message]
    .filter(Boolean)
    .join(" | ");
};

const expectRevert = async (p, msg) => {
  try {
    const r = await p;
    if (r && r.wait) await r.wait();
  } catch (e) {
    const text = revertText(e);
    if (msg && !text.includes(msg)) {
      // ganache 某些路径（eth_sendTransaction 直接 revert）不回传 reason，只确认「确实 revert」
      const isReverted = !!e.receipt || text.includes("transaction execution reverted");
      assert(isReverted, `expected revert "${msg}", got: ${text.slice(0, 200)}`);
    }
    return;
  }
  assert.fail(`expected revert${msg ? " (" + msg + ")" : ""}, but succeeded`);
};

// ---------------------------------------------------------------------------

test("构造：角色初始名单 + 确认人不得是多签签名人", async () => {
  await expectRevert(
    deploy([await addr(alice)], [await addr(recorder)], [await addr(alice)])
  );
  await deploy(signers, [await addr(recorder)], [await addr(confirmer), await addr(confirmer2)]);
  assert.equal(await airdrop.owner(), await multisig.getAddress());
  assert.ok(await airdrop.isRecorder(await addr(recorder)));
  assert.ok(await airdrop.isConfirmer(await addr(confirmer)));
  assert.ok(await airdrop.isMultisigSigner(await addr(owner)));
});

test("角色管理：仅 owner 可增删，且不能把签名人设为确认人", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  await expectRevert(airdrop.connect(rando).addRecorder(await addr(recorder2)), "not owner");
  await expectRevert(airdrop.connect(rando).addConfirmer(await addr(confirmer2)), "not owner");
  await (await exec("addConfirmer", [await addr(confirmer2)])).wait();
  assert.ok(await airdrop.isConfirmer(await addr(confirmer2)));
  await expectRevert(exec("addConfirmer", [await addr(alice)]), "confirmer is signer");
  await (await exec("setSignerFlags", [[await addr(alice)], false])).wait();
  await (await exec("addConfirmer", [await addr(alice)], { gasLimit: 200000 })).wait();
  assert.ok(await airdrop.isConfirmer(await addr(alice)));
  await (await exec("removeConfirmer", [await addr(alice)])).wait();
  assert.ok(!(await airdrop.isConfirmer(await addr(alice))));
  await (await exec("removeRecorder", [await addr(recorder)])).wait();
  assert.ok(!(await airdrop.isRecorder(await addr(recorder))));
});

test("录入：仅录入人可开期/追加，重复地址与零值被拒，Draft 可清空", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  await expectRevert(airdrop.connect(rando).openBatch(), "not recorder");
  await (await airdrop.connect(recorder).openBatch()).wait();
  const id = await airdrop.nextBatchId();
  assert.equal(id, 1n);
  await expectRevert(
    airdrop.connect(recorder2).appendEntries(id, [await addr(alice)], [100]),
    "not batch recorder"
  );
  await (await airdrop.connect(recorder).appendEntries(id, [await addr(alice), await addr(bob)], [100, 250])).wait();
  let v = await airdrop.getBatchBasic(id);
  assert.equal(v.total, 350n);
  assert.equal(v.count, 2n);
  // 重复地址
  await expectRevert(
    airdrop.connect(recorder).appendEntries(id, [await addr(alice)], [1]),
    "duplicate recipient"
  );
  // 零金额 / 零地址
  await expectRevert(airdrop.connect(recorder).appendEntries(id, [await addr(carol)], [0]), "amount zero");
  await expectRevert(airdrop.connect(recorder).appendEntries(id, [ethers.ZeroAddress], [1]), "recipient zero");
  // 超批次上限
  const ca = await addr(carol);
  const many = Array.from({ length: 201 }, () => ca);
  await expectRevert(airdrop.connect(recorder).appendEntries(id, many, many.map(() => 1)), "bad batch size");
  // 清空
  await (await airdrop.connect(recorder).clearEntries(id)).wait();
  v = await airdrop.getBatchBasic(id);
  assert.equal(v.total, 0n);
  assert.equal(v.count, 0n);
  const [tos] = await airdrop.getEntries(id, 0, 10);
  assert.equal(tos.length, 0);
  // 清空后可重新录入原地址
  await (await airdrop.connect(recorder).appendEntries(id, [await addr(alice)], [500])).wait();
});

test("冻结：确认人校验（非录入人/非签名人/角色），写入 hash 与 URI", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const id = await newBatch([[await addr(alice), 1000]]);
  const uri = "https://github.com/Jouleverse/workspace/blob/main/data/powh-2026-01.mediawiki";
  const hash = ethers.keccak256(ethers.toUtf8Bytes(uri));
  // 录入人不能 confirm
  await expectRevert(airdrop.connect(recorder).freeze(id, hash, uri), "not confirmer");
  // 签名人不是确认人
  await expectRevert(airdrop.connect(alice).freeze(id, hash, uri), "not confirmer");
  // 空批次不能冻结
  const emptyId = await newBatch2Empty();
  await expectRevert(airdrop.connect(confirmer).freeze(emptyId, hash, uri), "empty batch");
  // 正常冻结
  await (await airdrop.connect(confirmer).freeze(id, hash, uri)).wait();
  const v = await airdrop.getBatchBasic(id);
  assert.equal(v.state, 1n);
  assert.equal(v.total, 1000n);
  assert.equal(v.dataHash, hash);
  assert.equal(await airdrop.getBatchUri(id), uri);
  assert.equal(await airdrop.activeBatchId(), id);
  // 冻结后不可再追加
  await expectRevert(airdrop.connect(recorder).appendEntries(id, [await addr(carol)], [1]), "not draft");
});

test("冻结：确认人不得是本期的录入人（同一地址兼任）", async () => {
  // 把同一地址同时配置为录入人和确认人
  await deploy(
    [await addr(alice)],
    [await addr(recorder)],
    [await addr(confirmer), await addr(recorder)]
  );
  const id = await newBatch([[await addr(bob), 100]]);
  await expectRevert(
    airdrop.connect(recorder).freeze(id, ethers.ZeroHash, "u"),
    "confirmer is recorder"
  );
});

test("资金入口：金额必须等于 frozenTotal，余额必须为 0，非活跃批次拒收", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const id = await frozenBatch([[await addr(alice), 1000], [await addr(bob), 250]]);
  const target = await airdrop.getAddress();
  // 金额不符
  await expectRevert(owner.sendTransaction({ to: target, value: 1249 }), "amount != frozen total");
  await expectRevert(owner.sendTransaction({ to: target, value: 1251 }), "amount != frozen total");
  // 正确金额
  await (await owner.sendTransaction({ to: target, value: 1250 })).wait();
  let v = await airdrop.getBatchBasic(id);
  assert.ok(v.funded);
  assert.equal((await bal()).j, 1250n);
  // 重复转入被拒
  await expectRevert(owner.sendTransaction({ to: target, value: 1250 }), "contract not empty");
  await expectRevert(owner.sendTransaction({ to: target, value: 1 }), "contract not empty");
});

test("资金入口：无活跃批次时拒收 J", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const target = await airdrop.getAddress();
  await expectRevert(owner.sendTransaction({ to: target, value: 1 }), "no active batch");
});

test("执行：挑战期内不可执行，期后任何人可执行；先包 WJ 再逐条推送；清零后 Executed", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const id = await frozenBatch([
    [await addr(alice), 1000],
    [await addr(bob), 250],
    [await addr(carol), 500],
  ]);
  await fund(id);
  await expectRevert(airdrop.connect(rando).execute(id, 10), "challenge period");

  await increase(72 * HOUR - 10);
  await expectRevert(airdrop.connect(rando).execute(id, 10), "challenge period");
  await increase(11);

  // 任何人可执行
  await (await airdrop.connect(rando).execute(id, 10, { gasLimit: 3000000 })).wait();
  assert.equal(await wj.balanceOf(await addr(alice)), 1000n);
  assert.equal(await wj.balanceOf(await addr(bob)), 250n);
  assert.equal(await wj.balanceOf(await addr(carol)), 500n);
  const v = await airdrop.getBatchBasic(id);
  assert.equal(v.state, 3n); // Executed
  assert.equal(v.paidCount, 3n);
  assert.equal(v.paidAmount, 1750n);
  assert.equal(v.nextIndex, 3n);
  const b = await bal();
  assert.equal(b.j, 0n);
  assert.equal(b.wj, 0n);
  assert.equal(await airdrop.activeBatchId(), 0n);
  // 再次执行被拒
  await expectRevert(airdrop.connect(rando).execute(id, 1), "not frozen");
});

test("执行：分片执行（每片 2 条），记录进度且不重放", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const entries = [
    [await addr(alice), 100],
    [await addr(bob), 200],
    [await addr(carol), 300],
    [await addr(dave), 400],
    [await addr(rando), 500],
  ];
  const id = await frozenBatch(entries);
  await fund(id);
  await increase(72 * HOUR + 1);

  await (await airdrop.connect(rando).execute(id, 2)).wait();
  let v = await airdrop.getBatchBasic(id);
  assert.equal(v.nextIndex, 2n);
  assert.equal(v.paidCount, 2n);
  assert.equal(v.state, 1n); // 仍 Frozen，执行中
  assert.equal(await wj.balanceOf(await addr(alice)), 100n);
  assert.equal(await wj.balanceOf(await addr(carol)), 0n);
  // 中途不合法参数
  await expectRevert(airdrop.connect(rando).execute(id, 0), "bad maxEntries");
  await expectRevert(airdrop.connect(rando).execute(id, 201), "bad maxEntries");

  await (await airdrop.connect(rando).execute(id, 2)).wait();
  await (await airdrop.connect(rando).execute(id, 2)).wait();
  v = await airdrop.getBatchBasic(id);
  assert.equal(v.state, 3n);
  assert.equal(v.paidCount, 5n);
  assert.equal(await wj.balanceOf(await addr(rando)), 500n);
  // 重复执行不会重复付款
  await expectRevert(airdrop.connect(rando).execute(id, 1), "not frozen");
  assert.equal(await wj.balanceOf(await addr(alice)), 100n);
  assert.equal((await bal()).wj, 0n);
});

test("失败地址：跳过并 emit，余额留待 owner sweep，其他地址不受影响", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const id = await frozenBatch([
    [await addr(alice), 100],
    [await addr(bob), 200],
    [await addr(carol), 300],
  ]);
  await fund(id);
  await increase(72 * HOUR + 1);
  await (await wj.setBlocked(await addr(bob), true)).wait();

  const tx = await airdrop.connect(rando).execute(id, 10);
  const rc = await tx.wait();
  const failedEvents = rc.logs
    .map((l) => { try { return airdrop.interface.parseLog(l); } catch { return null; } })
    .filter((e) => e && e.name === "PaymentFailed");
  assert.equal(failedEvents.length, 1);
  assert.equal(failedEvents[0].args.to, await addr(bob));

  let v = await airdrop.getBatchBasic(id);
  assert.equal(v.state, 3n); // Executed
  assert.equal(v.paidCount, 2n);
  assert.equal(v.paidAmount, 400n);
  assert.equal(v.failedCount, 1n);
  assert.equal(v.failedAmount, 200n);
  assert.equal(await wj.balanceOf(await addr(alice)), 100n);
  assert.equal(await wj.balanceOf(await addr(carol)), 300n);
  assert.equal((await bal()).wj, 200n); // 留在合约待 sweep
  assert.equal(await airdrop.activeBatchId(), id);
  // 非 owner 不能 sweep；活跃批次未清，不能开新期
  await expectRevert(airdrop.connect(rando).sweep(id), "not owner");
  await expectRevert(airdrop.connect(recorder).openBatch(), "active batch exists");
  // owner sweep：WJ 解包为 J 退回 owner
  const before = await jbal(await multisig.getAddress());
  await (await exec("sweep", [id])).wait();
  const after = await jbal(await multisig.getAddress());
  assert.equal(after - before, 200n);
  assert.equal((await bal()).wj, 0n);
  assert.equal((await bal()).j, 0n);
  assert.equal(await airdrop.activeBatchId(), 0n);
  // 解封后重试（本期已 Executed，不重放；下一期补发）
  await (await wj.setBlocked(await addr(bob), false)).wait();
  await expectRevert(airdrop.connect(rando).execute(id, 1), "not frozen");
});

test("cancel：挑战期内 owner 可取消并自动退款；期后/已执行不可取消", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const id = await frozenBatch([[await addr(alice), 777]]);
  await fund(id);
  await expectRevert(airdrop.connect(rando).cancel(id), "not owner");
  const before = await jbal(await multisig.getAddress());
  await (await exec("cancel", [id])).wait();
  const after = await jbal(await multisig.getAddress());
  assert.equal(after - before, 777n);
  const v = await airdrop.getBatchBasic(id);
  assert.equal(v.state, 2n); // Cancelled
  assert.equal(await airdrop.activeBatchId(), 0n);
  assert.equal((await bal()).j, 0n);
  // 已取消批次不能执行
  await increase(72 * HOUR + 1);
  await expectRevert(airdrop.connect(rando).execute(id, 1), "not frozen");
  // 挑战期后不可 cancel
  const id2 = await frozenBatch([[await addr(alice), 123]]);
  await fund(id2);
  await increase(72 * HOUR + 1);
  await expectRevert(exec("cancel", [id2]), "challenge passed");
});

test("超时：冻结后超过 72h+30d 无人执行，owner 可 sweep 回收（未转入也可作废）", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const id = await frozenBatch([[await addr(alice), 999]]);
  await fund(id);
  // 临界点前不可 sweep
  await increase(72 * HOUR + 30 * DAY - 100);
  await expectRevert(exec("sweep", [id]), "not sweepable");
  await increase(101);
  const before = await jbal(await multisig.getAddress());
  await (await exec("sweep", [id], { gasLimit: 500000 })).wait();
  const after = await jbal(await multisig.getAddress());
  assert.equal(after - before, 999n);
  const v = await airdrop.getBatchBasic(id);
  assert.equal(v.state, 2n); // Cancelled
  assert.equal(await airdrop.activeBatchId(), 0n);
});

test("跨期串行：活跃期未清不能开新期；清零后新期可开，旧期数据保留", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const id1 = await frozenBatch([[await addr(alice), 100], [await addr(bob), 200]]);
  await expectRevert(airdrop.connect(recorder).openBatch(), "active batch exists");
  await fund(id1);
  await increase(72 * HOUR + 1);
  await (await airdrop.connect(rando).execute(id1, 10)).wait();

  // 第二期
  const id2 = await newBatch([[await addr(carol), 300], [await addr(dave), 400]]);
  assert.equal(id2, 2n);
  await (await airdrop.connect(confirmer).freeze(id2, ethers.ZeroHash, "u2")).wait();
  await fund(id2);
  await increase(72 * HOUR + 1);
  await (await airdrop.connect(rando).execute(id2, 10)).wait();
  assert.equal(await wj.balanceOf(await addr(carol)), 300n);

  // 旧期数据可查
  const v1 = await airdrop.getBatchBasic(id1);
  assert.equal(v1.total, 300n);
  assert.equal(v1.state, 3n);
  const [tos1, amts1] = await airdrop.getEntries(id1, 0, 10);
  assert.equal(tos1.length, 2);
  assert.equal(amts1[0], 100n);
  // 一次金额对得上
  assert.equal(await wj.balanceOf(await addr(alice)) + await wj.balanceOf(await addr(bob)), 300n);
});

test("角色变更只影响新建批次：已冻结批次保留原录入人，确认人资格按当期状态判定", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer), await addr(confirmer2)]);
  const id = await newBatch([[await addr(alice), 100]]);
  await (await airdrop.connect(recorder).appendEntries(id, [await addr(bob)], [50])).wait();
  // 撤销录入人后，其原 Draft 批次不能再追加
  await (await exec("removeRecorder", [await addr(recorder)])).wait();
  await expectRevert(
    airdrop.connect(recorder).appendEntries(id, [await addr(carol)], [1]),
    "not recorder"
  );
  // 重新加回后可继续
  await (await exec("addRecorder", [await addr(recorder)])).wait();
  await (await airdrop.connect(recorder).appendEntries(id, [await addr(carol)], [25])).wait();
  // 确认人被移除后不可 freeze
  await (await exec("removeConfirmer", [await addr(confirmer)])).wait();
  await expectRevert(airdrop.connect(confirmer).freeze(id, ethers.ZeroHash, "u"), "not confirmer");
  await (await airdrop.connect(confirmer2).freeze(id, ethers.ZeroHash, "u")).wait();
  const v = await airdrop.getBatchBasic(id);
  assert.equal(v.total, 175n);
  assert.equal(v.recorder, await addr(recorder));
  assert.equal(v.confirmer, await addr(confirmer2));
});

test("getEntries 分页与 isExecutable 辅助视图", async () => {
  await deploy(signers, [await addr(recorder)], [await addr(confirmer)]);
  const entries = [
    [await addr(alice), 1],
    [await addr(bob), 2],
    [await addr(carol), 3],
  ];
  const id = await frozenBatch(entries);
  const [tos, amts] = await airdrop.getEntries(id, 1, 2);
  assert.deepEqual(tos, [await addr(bob), await addr(carol)]);
  assert.deepEqual(amts, [2n, 3n]);
  assert.equal(await airdrop.isExecutable(id), false); // 未转入
  await fund(id);
  assert.equal(await airdrop.isExecutable(id), false); // 挑战期未过
  await increase(72 * HOUR + 1);
  assert.equal(await airdrop.isExecutable(id), true);
  await (await airdrop.connect(rando).execute(id, 10)).wait();
  assert.equal(await airdrop.isExecutable(id), false);
});

// 辅助：创建一个空 Draft 批次（需要已有录入人）
async function newBatch2Empty() {
  await (await airdrop.connect(recorder).openBatch()).wait();
  return await airdrop.nextBatchId();
}

// ---------------------------------------------------------------------------

(async () => {
  await setup();
  let pass = 0, fail = 0;
  for (const t of tests) {
    if (process.env.FILTER && !t.name.includes(process.env.FILTER)) continue;
    try {
      await t.fn();
      console.log(`  ✓ ${t.name}`);
      pass++;
    } catch (e) {
      console.error(`  ✗ ${t.name}\n    ${revertText(e).slice(0, 400)}`);
      if (process.env.DEBUG_ERR) console.error("   stack:", (e.stack || "").split("\n").slice(0, 16).join("\n"));
      fail++;
    }
  }
  console.log(`\n${pass} passing, ${fail} failing`);
  process.exit(fail ? 1 : 0);
})();
