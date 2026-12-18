// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice 测试用 WJ 模拟合约：语义对齐 Jouleverse/WJOULE 的 WJ.sol（1:1 包装，无手续费），
///         额外提供 blocklist 以便覆盖「个别地址转账失败」路径。
contract MockWJ {
    string public constant name = "Wrapped Joule";
    string public constant symbol = "WJ";
    uint8 public constant decimals = 18;

    mapping(address => uint256) public balanceOf;
    mapping(address => bool) public blocked;

    receive() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function withdraw(uint256 value) external {
        require(balanceOf[msg.sender] >= value, "WJ: burn amount exceeds balance");
        balanceOf[msg.sender] -= value;
        (bool ok, ) = payable(msg.sender).call{value: value}("");
        require(ok, "WJ: J transfer failed");
    }

    function withdrawTo(address payable to, uint256 value) external {
        require(balanceOf[msg.sender] >= value, "WJ: burn amount exceeds balance");
        balanceOf[msg.sender] -= value;
        (bool ok, ) = to.call{value: value}("");
        require(ok, "WJ: J transfer failed");
    }

    function transfer(address to, uint256 value) external returns (bool) {
        require(!blocked[to], "WJ: recipient blocked");
        require(balanceOf[msg.sender] >= value, "WJ: transfer amount exceeds balance");
        balanceOf[msg.sender] -= value;
        balanceOf[to] += value;
        return true;
    }

    function setBlocked(address who, bool flag) external {
        blocked[who] = flag;
    }
}
