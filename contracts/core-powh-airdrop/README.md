# Core PoWh 激励发放合约（CorePoWHAirdrop）

对应 JIPS#16《Core PoWh 激励发放合约（推送式 · 72h 挑战期 · 数资分离）》的 M1 交付物。

- 合约：`contracts/CorePoWHAirdrop.sol`（Solidity ^0.8.20，目标 EVM = paris，非升级/一过性合约）
- 测试：`test/airdrop.test.js`（ganache + ethers v6，15 个用例全绿）
- 编译器：`scripts/compile.js`（solc 0.8.20，`evmVersion: paris`，因 J 链节点基于 geth 1.10.25，不支持 PUSH0）

```bash
npm install          # solc / ganache / ethers
node scripts/compile.js
node test/airdrop.test.js
```

## 设计要点

### 角色

| 角色 | 权限 | 合约层约束 |
|---|---|---|
| `owner` | 角色名单、cancel、sweep | 构造时 = 创世多签合约地址，不可变 |
| 录入人 `isRecorder` | `openBatch` / `appendEntries` / `clearEntries` | 只能动 Draft 数据，不能 freeze、不能动钱 |
| 确认人 `isConfirmer` | `freeze` | 强制 ≠ 本期录入人；强制不在多签签名人名单 |
| 执行人 | `execute` | 任何人（permissionless），需挑战期满 + 已足额转入 |


角色名单由 owner 增删，全部 emit 事件；`isMultisigSigner` 名单（初始快照、owner 可更新以配合 #20 换届）用于 `confirm` 时的强校验。

### 状态机（按 batchId 独立存储，单实例多期串行）

```
Draft --freeze(确认人)--> Frozen --(72h 挑战期)--> 可执行
                            |-- cancel(owner, 挑战期内) --> Cancelled（已转入的 J 自动退回 owner）
                            |-- execute 逐条推送(任何人) --> Executed
                            |        |-- 全部成功：要求 J/WJ 余额均归零 --> activeBatchId 清零
                            |        |-- 有失败：跳过并 emit PaymentFailed，余额留待 owner sweep
                            |-- 超时(72h+30d 未执行) owner sweep --> Cancelled
```

新期前置条件：`activeBatchId == 0` 且 `address(this).balance == 0` 且 `WJ.balanceOf(this) == 0`。

### 资金入口

```solidity
receive() external payable {
    require(address(this).balance == msg.value, "contract not empty");
    ...
    require(msg.value == b.total, "amount != frozen total");
}
```
- 转入前余额必须为 0（`balance == msg.value` 的正向写法），否则任何转入一律 revert；
- 金额必须严格等于冻结总额 `total`（append 时累加，freeze 时固定）；
- 只有存在活跃 Frozen 批次且尚未转入时才可接收，避免误转/重复转入。

### 发放

- 首次执行时把合约内 J 一次性 `WJ.deposit{value: balance}()` 包成 WJ；随后逐条 `WJ.transfer`；
- 每条成功 emit `Payment`，失败 try/catch 跳过并 emit `PaymentFailed`；
- 分片执行 `execute(batchId, maxEntries)`，`maxEntries ≤ 200`，按 `nextIndex` 推进、天然防重放；
- 执行前校验 `WJ.balanceOf(this) >= total - paidAmount`；
- 全部处理完 → `Executed`；无失败时强校验 J/WJ 余额均为 0。

### owner 出口

- `cancel(batchId)`：仅 Frozen 且挑战期内（执行未开始）可取消，已转入的 J 全额退回 owner；
- `sweep(batchId)`：两种情形 —— ① Executed 且有失败地址留下的余额；② Frozen 且已过 `72h + 30d` 超时窗口。回收时 WJ 用 `withdrawTo(owner)` 直接解包给 owner，J 直接转入 owner。

### 其他约束（对应 JIPS#16 待确认问题）

- **批量录入**：链上分批 `appendEntries`，单次 ≤200 条；同批次内地址去重（防重复录入重复付款）；
- **数据完整性**：`freeze(batchId, dataHash, dataUri)` 写入整期数据 hash 与 GitHub 明细链接；
- **跨期/多期**：`mapping(uint256 => Batch)`，各期状态互不干扰，历史数据只读保留；
- **无 pause、无升级**：急停只有 cancel / sweep 两条路。

## 待确认/后续

- WJ 合约地址与 `deposit/withdraw` 1:1、无手续费的链上实测（#16 待确认问题 8）——部署参数按实际地址传入；
- 初始录入人/确认人名单、多签签名人名单，部署时确定；
- gas 实测（测试网试跑 M2）；
- 纯前端 calldata 工具页（M1 并列交付）。

## 部署参数

```solidity
constructor(
    address owner_,         // 创世多签合约
    address wj_,            // WJ: 0x7fba9BB966189Db8C4fE33B7bf67Bfa24203c6AD
    address[] signers_,     // 部署时多签签名人名单
    address[] recorders_,   // 初始录入人
    address[] confirmers_   // 初始确认人（须均不在 signers_ 中）
)
```

## 测试覆盖（15 项）

1. 构造：角色初始名单 + 确认人不得是多签签名人
2. 角色管理：仅 owner 可增删，且不能把签名人设为确认人
3. 录入：仅录入人可开期/追加；重复地址、零值、超批量被拒；Draft 可清空后重录
4. 冻结：确认人校验（非录入人/非签名人/角色），写入 hash 与 URI
5. 冻结：确认人不得是本期的录入人（同址兼任）
6. 资金入口：金额必须等于 frozenTotal；余额必须为 0；重复转入被拒
7. 资金入口：无活跃批次拒收 J
8. 执行：挑战期内不可执行，期后任何人可执行；先包 WJ 再逐条推送；清零后 Executed
9. 执行：分片执行（每片 2 条），记录进度且不重放
10. 失败地址：跳过并 emit，余额留待 owner sweep，其他地址不受影响
11. cancel：挑战期内 owner 可取消自动退款；期后不可取消
12. 超时：冻结后 72h+30d 无人执行，owner 可 sweep
13. 跨期串行：活跃期未清不能开新期；清零后可开新期且旧期数据保留
14. 角色变更只影响新建批次
15. 辅助视图：getEntries 分页 / isExecutable
