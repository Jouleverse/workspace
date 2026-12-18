// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice 测试用「创世多签合约」替身：owner 是合约，通过 exec 调用目标合约并透传 revert
contract MockMultisig {
    receive() external payable {}

    function exec(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }
}
