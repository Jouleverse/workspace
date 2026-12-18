// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev 极简 WJ 接口（与 Jouleverse/WJOULE 的 WJ.sol 对齐：deposit / withdraw / withdrawTo / transfer / balanceOf）
interface IWJToken {
    function deposit() external payable;

    function withdraw(uint256 value) external;

    function withdrawTo(address payable to, uint256 value) external;

    function transfer(address to, uint256 value) external returns (bool);

    function balanceOf(address who) external view returns (uint256);
}

/// @title Core PoWHAirdrop — Core PoWh 激励发放合约（推送式 · 72h 挑战期 · 数资分离）
/// @notice 对应 Jouleverse/JIPS#16：一过性（非升级）合约，单实例可跑多期（按期串行）。
///         - owner = 创世多签合约，负责角色名单、challenge 期内 cancel、以及 sweep 回收余额。
///         - 录入人只能建期 / append 明细，不能确认、不能动钱。
///         - 确认人只能 freeze，且必须 ≠ 本期录入人、且不是多签签名人。
///         - 挑战期满后任何人可执行（permissionless），先将 J 包成 WJ 再逐条推送。
///         - 各期状态按 batchId 独立存储；转入前校验「转入前余额必须为 0」天然到期串行。
contract CorePoWHAirdrop {
    // ---------------------------------------------------------------------
    // 常量
    // ---------------------------------------------------------------------

    string public constant NAME = "CorePoWHAirdrop";
    string public constant VERSION = "1.0.0";

    uint256 public constant CHALLENGE_PERIOD = 72 hours;
    /// @notice 冻结后超过该期限仍未被执行的批次，owner 可 sweep（收回/作废）。
    uint256 public constant EXECUTION_TIMEOUT = 30 days;
    /// @notice 单次 appendEntries 的最大条数（纯前端工具页按此分批）。
    uint256 public constant MAX_ENTRIES_PER_APPEND = 200;

    // ---------------------------------------------------------------------
    // 状态
    // ---------------------------------------------------------------------

    enum BatchState {
        Draft,
        Frozen,
        Cancelled,
        Executed
    }

    struct Entry {
        address to;
        uint256 amount;
    }

    struct BatchView {
        BatchState state;
        address recorder;
        address confirmer;
        uint256 total;
        uint256 count;
        uint256 nextIndex;
        uint256 paidCount;
        uint256 paidAmount;
        uint256 failedCount;
        uint256 failedAmount;
        uint256 frozenAt;
        bool funded;
        bytes32 dataHash;
    }

    struct Batch {
        BatchState state;
        address recorder; // 本期录入人（建期地址，不可变）
        address confirmer; // 冻结人
        uint256 total; // 本期总额（append 时累加，freeze 后固定）
        uint256 count; // 明细条数
        uint256 nextIndex; // 下一条待发放索引
        uint256 paidCount; // 成功发放条数
        uint256 paidAmount; // 成功发放金额
        uint256 failedCount; // 失败条数
        uint256 failedAmount; // 失败金额（留下余额由 owner sweep）
        uint256 frozenAt; // 冻结时间
        bool funded; // 是否已足额转入 J
        bytes32 dataHash; // 整期数据 hash（冻结时写入）
        string dataUri; // 数据明细链接（GitHub）
        Entry[] entries;
    }

    address public immutable owner;
    address public immutable wj;

    uint256 public nextBatchId;
    /// @notice 当前活跃批次（已冻结、尚未终态）。0 表示无。
    uint256 public activeBatchId;

    mapping(uint256 => Batch) private _batches;
    /// @notice 批次内收款地址唯一性防护（防重复录入导致重复付款）
    mapping(uint256 => mapping(address => bool)) private _seen;

    mapping(address => bool) public isRecorder;
    mapping(address => bool) public isConfirmer;
    /// @notice 部署时快照（并可被 owner 更新）的多签签名人名单：确认人不得在其中
    mapping(address => bool) public isMultisigSigner;

    uint256 private _lock = 1;

    // ---------------------------------------------------------------------
    // 事件
    // ---------------------------------------------------------------------

    event RecorderAdded(address indexed account);
    event RecorderRemoved(address indexed account);
    event ConfirmerAdded(address indexed account);
    event ConfirmerRemoved(address indexed account);
    event SignerFlagSet(address indexed account, bool flagged);

    event BatchOpened(uint256 indexed batchId, address indexed recorder);
    event EntriesAppended(uint256 indexed batchId, uint256 startIndex, uint256 count, uint256 newTotal);
    event EntriesCleared(uint256 indexed batchId);

    event Frozen(
        uint256 indexed batchId,
        address indexed confirmer,
        uint256 total,
        uint256 count,
        bytes32 dataHash,
        string dataUri
    );
    event Funded(uint256 indexed batchId, address indexed from, uint256 amount);

    event Payment(uint256 indexed batchId, uint256 index, address indexed to, uint256 amount);
    event PaymentFailed(uint256 indexed batchId, uint256 index, address indexed to, uint256 amount);
    event Progress(
        uint256 indexed batchId,
        uint256 nextIndex,
        uint256 paidCount,
        uint256 paidAmount,
        uint256 failedCount,
        uint256 failedAmount
    );
    event Executed(
        uint256 indexed batchId,
        uint256 paidCount,
        uint256 paidAmount,
        uint256 failedCount,
        uint256 failedAmount
    );
    event Cancelled(uint256 indexed batchId, address indexed by, uint256 refunded);
    event Swept(uint256 indexed batchId, address indexed to, uint256 wjAmount, uint256 jAmount);

    // ---------------------------------------------------------------------
    // 修饰符
    // ---------------------------------------------------------------------

    modifier onlyOwner() {
        require(msg.sender == owner, "CorePoWHAirdrop: not owner");
        _;
    }

    modifier nonReentrant() {
        require(_lock == 1, "CorePoWHAirdrop: reentrant");
        _lock = 2;
        _;
        _lock = 1;
    }

    // ---------------------------------------------------------------------
    // 构造
    // ---------------------------------------------------------------------

    /// @param owner_ 创世多签合约地址
    /// @param wj_ WJ 合约地址
    /// @param signers_ 部署时多签签名人名单（用于「确认人不得是多签人」校验）
    /// @param recorders_ 初始录入人名单
    /// @param confirmers_ 初始确认人名单（须均不在 signers_ 中）
    constructor(
        address owner_,
        address wj_,
        address[] memory signers_,
        address[] memory recorders_,
        address[] memory confirmers_
    ) {
        require(owner_ != address(0), "owner zero");
        require(wj_ != address(0), "wj zero");
        owner = owner_;
        wj = wj_;

        for (uint256 i = 0; i < signers_.length; i++) {
            require(signers_[i] != address(0), "signer zero");
            isMultisigSigner[signers_[i]] = true;
            emit SignerFlagSet(signers_[i], true);
        }
        for (uint256 i = 0; i < recorders_.length; i++) {
            require(recorders_[i] != address(0), "recorder zero");
            isRecorder[recorders_[i]] = true;
            emit RecorderAdded(recorders_[i]);
        }
        for (uint256 i = 0; i < confirmers_.length; i++) {
            require(confirmers_[i] != address(0), "confirmer zero");
            require(!isMultisigSigner[confirmers_[i]], "confirmer is signer");
            isConfirmer[confirmers_[i]] = true;
            emit ConfirmerAdded(confirmers_[i]);
        }
    }

    // ---------------------------------------------------------------------
    // 角色管理（owner）
    // ---------------------------------------------------------------------

    /// @notice owner 维护「哪些地址是多签签名人」的标记（签名人换届后由 owner 同步）
    function setSignerFlags(address[] calldata accounts, bool flagged) external onlyOwner {
        for (uint256 i = 0; i < accounts.length; i++) {
            require(accounts[i] != address(0), "signer zero");
            isMultisigSigner[accounts[i]] = flagged;
            emit SignerFlagSet(accounts[i], flagged);
        }
    }

    function addRecorder(address account) external onlyOwner {
        require(account != address(0), "recorder zero");
        isRecorder[account] = true;
        emit RecorderAdded(account);
    }

    function removeRecorder(address account) external onlyOwner {
        isRecorder[account] = false;
        emit RecorderRemoved(account);
    }

    function addConfirmer(address account) external onlyOwner {
        require(account != address(0), "confirmer zero");
        require(!isMultisigSigner[account], "confirmer is signer");
        isConfirmer[account] = true;
        emit ConfirmerAdded(account);
    }

    function removeConfirmer(address account) external onlyOwner {
        isConfirmer[account] = false;
        emit ConfirmerRemoved(account);
    }

    // ---------------------------------------------------------------------
    // 录入（录入人）
    // ---------------------------------------------------------------------

    /// @notice 开新期（Draft）。要求当前无活跃批次、合约内 J/WJ 余额均为 0（天然串行）
    function openBatch() external returns (uint256 batchId) {
        require(isRecorder[msg.sender], "not recorder");
        require(activeBatchId == 0, "active batch exists");
        require(address(this).balance == 0, "J not zero");
        require(IWJToken(wj).balanceOf(address(this)) == 0, "WJ not zero");

        batchId = ++nextBatchId;
        Batch storage b = _batches[batchId];
        b.state = BatchState.Draft;
        b.recorder = msg.sender;
        emit BatchOpened(batchId, msg.sender);
    }

    /// @notice 分批追加明细。仅本期录入人、仅 Draft 阶段。
    function appendEntries(uint256 batchId, address[] calldata tos, uint256[] calldata amounts)
        external
    {
        require(tos.length == amounts.length, "length mismatch");
        require(tos.length > 0 && tos.length <= MAX_ENTRIES_PER_APPEND, "bad batch size");

        Batch storage b = _batches[batchId];
        require(b.state == BatchState.Draft, "not draft");
        require(msg.sender == b.recorder, "not batch recorder");
        require(isRecorder[msg.sender], "not recorder");

        uint256 start = b.count;
        for (uint256 i = 0; i < tos.length; i++) {
            address to = tos[i];
            uint256 amount = amounts[i];
            require(to != address(0), "recipient zero");
            require(amount > 0, "amount zero");
            require(!_seen[batchId][to], "duplicate recipient");
            _seen[batchId][to] = true;
            b.entries.push(Entry({to: to, amount: amount}));
            b.total += amount;
        }
        b.count = start + tos.length;
        emit EntriesAppended(batchId, start, tos.length, b.total);
    }

    /// @notice 清空 Draft 阶段明细（录错时重来；不改变 batchId）
    function clearEntries(uint256 batchId) external {
        Batch storage b = _batches[batchId];
        require(b.state == BatchState.Draft, "not draft");
        require(msg.sender == b.recorder, "not batch recorder");

        address[] memory old = new address[](b.entries.length);
        for (uint256 i = 0; i < b.entries.length; i++) {
            old[i] = b.entries[i].to;
        }
        delete b.entries;
        for (uint256 i = 0; i < old.length; i++) {
            _seen[batchId][old[i]] = false;
        }
        b.total = 0;
        b.count = 0;
        emit EntriesCleared(batchId);
    }

    // ---------------------------------------------------------------------
    // 冻结（确认人）
    // ---------------------------------------------------------------------

    /// @notice 确认人核对后冻结数据，写入整期数据 hash 与明细链接，进入 72h 挑战期。
    function freeze(uint256 batchId, bytes32 dataHash, string calldata dataUri) external {
        Batch storage b = _batches[batchId];
        require(b.state == BatchState.Draft, "not draft");
        require(isConfirmer[msg.sender], "not confirmer");
        require(msg.sender != b.recorder, "confirmer is recorder");
        require(!isMultisigSigner[msg.sender], "confirmer is signer");
        require(b.count > 0 && b.total > 0, "empty batch");
        require(b.count == b.entries.length, "count mismatch");

        b.confirmer = msg.sender;
        b.dataHash = dataHash;
        b.dataUri = dataUri;
        b.frozenAt = block.timestamp;
        b.state = BatchState.Frozen;
        activeBatchId = batchId;

        emit Frozen(batchId, msg.sender, b.total, b.count, dataHash, dataUri);
    }

    // ---------------------------------------------------------------------
    // 资金入口
    // ---------------------------------------------------------------------

    /// @notice 预算 J 的唯一合法入口：转入前余额必须为 0，且金额严格等于当期 frozenTotal。
    ///         任何误转（余额非 0、金额不符、无活跃批次）都会 revert。
    receive() external payable {
        require(address(this).balance == msg.value, "contract not empty");
        uint256 batchId = activeBatchId;
        require(batchId != 0, "no active batch");
        Batch storage b = _batches[batchId];
        require(b.state == BatchState.Frozen, "not frozen");
        require(!b.funded, "already funded");
        require(msg.value == b.total, "amount != frozen total");

        b.funded = true;
        emit Funded(batchId, msg.sender, msg.value);
    }

    // ---------------------------------------------------------------------
    // 执行（任何人，挑战期满后）
    // ---------------------------------------------------------------------

    /// @notice 分片执行。首次执行时把合约内 J 整体包成 WJ；之后逐条推送，失败则跳过并 emit。
    /// @param maxEntries 本次最多处理条数（<= MAX_ENTRIES_PER_APPEND）
    function execute(uint256 batchId, uint256 maxEntries) external nonReentrant {
        require(maxEntries > 0 && maxEntries <= MAX_ENTRIES_PER_APPEND, "bad maxEntries");

        Batch storage b = _batches[batchId];
        require(b.state == BatchState.Frozen, "not frozen");
        require(block.timestamp >= b.frozenAt + CHALLENGE_PERIOD, "challenge period");
        require(b.funded, "not funded");

        uint256 jBal = address(this).balance;
        if (jBal > 0) {
            IWJToken(wj).deposit{value: jBal}();
        }

        uint256 remaining = b.total - b.paidAmount;
        require(IWJToken(wj).balanceOf(address(this)) >= remaining, "insufficient balance");

        uint256 idx = b.nextIndex;
        uint256 limit = idx + maxEntries;
        if (limit > b.count) limit = b.count;

        while (idx < limit) {
            Entry memory e = b.entries[idx];
            bool ok;
            try IWJToken(wj).transfer(e.to, e.amount) returns (bool sent) {
                ok = sent;
            } catch {
                ok = false;
            }
            if (ok) {
                b.paidCount += 1;
                b.paidAmount += e.amount;
                emit Payment(batchId, idx, e.to, e.amount);
            } else {
                b.failedCount += 1;
                b.failedAmount += e.amount;
                emit PaymentFailed(batchId, idx, e.to, e.amount);
            }
            idx += 1;
        }

        b.nextIndex = idx;

        if (idx == b.count) {
            // 全部处理完：无失败则要求彻底清零；有失败则留余额待 owner sweep
            if (b.failedAmount == 0) {
                require(IWJToken(wj).balanceOf(address(this)) == 0, "WJ dust");
                require(address(this).balance == 0, "J dust");
                activeBatchId = 0;
            }
            b.state = BatchState.Executed;
            emit Executed(batchId, b.paidCount, b.paidAmount, b.failedCount, b.failedAmount);
        } else {
            emit Progress(
                batchId, idx, b.paidCount, b.paidAmount, b.failedCount, b.failedAmount
            );
        }
    }

    // ---------------------------------------------------------------------
    // owner 紧急出口
    // ---------------------------------------------------------------------

    /// @notice 挑战期内取消本期；若已转入 J，自动全额退回 owner。数据作废，需重新开期。
    function cancel(uint256 batchId) external onlyOwner nonReentrant {
        Batch storage b = _batches[batchId];
        require(b.state == BatchState.Frozen, "not frozen");
        require(block.timestamp < b.frozenAt + CHALLENGE_PERIOD, "challenge passed");
        require(b.paidCount == 0 && b.failedCount == 0, "execution started");

        b.state = BatchState.Cancelled;
        activeBatchId = 0;

        uint256 refunded = address(this).balance;
        uint256 wjBal = IWJToken(wj).balanceOf(address(this));
        if (wjBal > 0) {
            IWJToken(wj).withdrawTo(payable(owner), wjBal);
        }
        if (refunded > 0) {
            (bool ok, ) = payable(owner).call{value: refunded}("");
            require(ok, "refund failed");
        }
        emit Cancelled(batchId, msg.sender, refunded);
    }

    /// @notice 回收余额：
    ///         1) 已 Executed 且有失败地址留下的余额（下一期补发）；
    ///         2) 冻结后超过 CHALLENGE_PERIOD + EXECUTION_TIMEOUT 仍未被执行的批次（作废并回收）。
    function sweep(uint256 batchId) external onlyOwner nonReentrant {
        Batch storage b = _batches[batchId];
        bool leftovers = (b.state == BatchState.Executed && activeBatchId == batchId);
        bool timedOut = (b.state == BatchState.Frozen
            && block.timestamp >= b.frozenAt + CHALLENGE_PERIOD + EXECUTION_TIMEOUT);
        require(leftovers || timedOut, "not sweepable");

        if (timedOut) {
            b.state = BatchState.Cancelled;
            emit Cancelled(batchId, msg.sender, 0);
        }

        uint256 wjBal = IWJToken(wj).balanceOf(address(this));
        uint256 jBal = address(this).balance;
        if (wjBal > 0) {
            IWJToken(wj).withdrawTo(payable(owner), wjBal);
        }
        if (jBal > 0) {
            (bool ok, ) = payable(owner).call{value: jBal}("");
            require(ok, "J sweep failed");
        }
        activeBatchId = 0;
        emit Swept(batchId, owner, wjBal, jBal);
    }

    // ---------------------------------------------------------------------
    // 只读查询
    // ---------------------------------------------------------------------

    function getBatchBasic(uint256 batchId) external view returns (BatchView memory v) {
        Batch storage b = _batches[batchId];
        v = BatchView({
            state: b.state,
            recorder: b.recorder,
            confirmer: b.confirmer,
            total: b.total,
            count: b.count,
            nextIndex: b.nextIndex,
            paidCount: b.paidCount,
            paidAmount: b.paidAmount,
            failedCount: b.failedCount,
            failedAmount: b.failedAmount,
            frozenAt: b.frozenAt,
            funded: b.funded,
            dataHash: b.dataHash
        });
    }

    function getBatchUri(uint256 batchId) external view returns (string memory) {
        return _batches[batchId].dataUri;
    }

    /// @notice 分页读取明细（工具页 / 对账脚本用）
    function getEntries(uint256 batchId, uint256 start, uint256 limit)
        external
        view
        returns (address[] memory tos, uint256[] memory amounts)
    {
        Batch storage b = _batches[batchId];
        uint256 n = b.count;
        if (start >= n) {
            return (new address[](0), new uint256[](0));
        }
        uint256 end = start + limit;
        if (end > n) end = n;
        uint256 len = end - start;
        tos = new address[](len);
        amounts = new uint256[](len);
        for (uint256 i = 0; i < len; i++) {
            Entry storage e = b.entries[start + i];
            tos[i] = e.to;
            amounts[i] = e.amount;
        }
    }

    /// @notice 期次是否可执行（工具页 precheck）
    function isExecutable(uint256 batchId) external view returns (bool) {
        Batch storage b = _batches[batchId];
        return b.state == BatchState.Frozen
            && b.funded
            && block.timestamp >= b.frozenAt + CHALLENGE_PERIOD
            && b.nextIndex < b.count;
    }
}
