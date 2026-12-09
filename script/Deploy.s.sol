// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {CampusEquipmentEscrow} from "../src/CampusEquipmentEscrow.sol";

interface Vm {
    function startBroadcast() external;
    function stopBroadcast() external;
}

contract DeployCampusEquipmentEscrow {
    Vm private constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external returns (CampusEquipmentEscrow escrow) {
        vm.startBroadcast();
        escrow = new CampusEquipmentEscrow();
        vm.stopBroadcast();
    }
}
