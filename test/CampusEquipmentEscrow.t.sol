// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {TestBase} from "./TestBase.sol";
import {CampusEquipmentEscrow} from "../src/CampusEquipmentEscrow.sol";

contract ReentrantBorrower {
    CampusEquipmentEscrow public immutable escrow;
    uint256 public reenterAttempts;
    bool public reenterSucceeded;

    constructor(CampusEquipmentEscrow _escrow) {
        escrow = _escrow;
    }

    function register() external {
        escrow.registerUser("MaliciousBorrower", "QmAvatarMalicious");
    }

    function book(uint256 listingId, uint64 pickupDeadline, uint64 returnDeadline) external payable returns (uint256) {
        return escrow.bookEquipment{value: msg.value}(listingId, pickupDeadline, returnDeadline);
    }

    function cancel(uint256 bookingId) external {
        escrow.cancelBooking(bookingId);
    }

    function attackClaim() external {
        escrow.claimFunds();
    }

    receive() external payable {
        if (reenterAttempts == 0) {
            reenterAttempts++;
            try escrow.claimFunds() {
                reenterSucceeded = true;
            } catch {
                reenterSucceeded = false;
            }
        }
    }
}

contract CampusEquipmentEscrowTest is TestBase {
    CampusEquipmentEscrow private escrow;

    address private coordinator = address(0x100);
    address private alice = address(0x200);
    address private bob = address(0x300);
    address private charlie = address(0x400);

    uint256 private constant RENTAL_FEE = 0.02 ether;
    uint256 private constant DEPOSIT = 0.08 ether;
    uint256 private constant TOTAL_ESCROW = 0.10 ether;

    function setUp() public {
        vm.warp(1_700_000_000);
        vm.deal(coordinator, 10 ether);
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
        vm.deal(charlie, 10 ether);

        vm.prank(coordinator);
        escrow = new CampusEquipmentEscrow();
    }

    function _registerAliceAndBob() internal {
        vm.prank(alice);
        escrow.registerUser("Alice Media Club", "QmAvatarAlice");

        vm.prank(bob);
        escrow.registerUser("Bob Film Soc", "QmAvatarBob");
    }

    function _createDefaultListing() internal returns (uint256 listingId) {
        vm.prank(alice);
        listingId = escrow.createListing(RENTAL_FEE, DEPOSIT, "QmListingSonyA7");
    }

    function _bookDefaultListing(
        uint256 listingId,
        uint64 pickupOffset,
        uint64 returnOffset
    ) internal returns (uint256 bookingId) {
        uint64 pickup = uint64(block.timestamp + pickupOffset);
        uint64 ret = uint64(block.timestamp + returnOffset);
        vm.prank(bob);
        bookingId = escrow.bookEquipment{value: TOTAL_ESCROW}(listingId, pickup, ret);
    }

    // ─────────────────────── Registration & Role Isolation ───────────────────────

    function test_RegisterUserAndRoleGetters() public {
        assertEq(escrow.getRole(coordinator), "COORDINATOR", "coordinator role");
        assertEq(escrow.getRole(alice), "UNREGISTERED", "unregistered before signup");

        vm.prank(alice);
        escrow.registerUser("Alice", "QmAvatar1");

        assertEq(escrow.getRole(alice), "REGISTERED", "registered after signup");
        CampusEquipmentEscrow.UserProfile memory profile = escrow.getUser(alice);
        assertEq(profile.name, "Alice", "stored name");
        assertEq(profile.ipfsAvatarCID, "QmAvatar1", "stored avatar cid");
        assertEq(profile.registered, true, "registered flag");
    }

    function test_CoordinatorCannotRegisterOrListOrBook() public {
        vm.prank(coordinator);
        vm.expectRevert(CampusEquipmentEscrow.CoordinatorRestricted.selector);
        escrow.registerUser("Admin", "QmAvatarAdmin");

        vm.prank(coordinator);
        vm.expectRevert(CampusEquipmentEscrow.CoordinatorRestricted.selector);
        escrow.createListing(RENTAL_FEE, DEPOSIT, "QmDetails");

        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();

        vm.prank(coordinator);
        vm.expectRevert(CampusEquipmentEscrow.CoordinatorRestricted.selector);
        escrow.bookEquipment{value: TOTAL_ESCROW}(
            listingId,
            uint64(block.timestamp + 1 hours),
            uint64(block.timestamp + 2 hours)
        );
    }

    function test_DuplicateRegistrationAndEmptyInputsRevert() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(CampusEquipmentEscrow.EmptyInput.selector, "name"));
        escrow.registerUser("", "QmAvatar");

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(CampusEquipmentEscrow.EmptyInput.selector, "ipfsAvatarCID")
        );
        escrow.registerUser("Alice", "");

        vm.prank(alice);
        escrow.registerUser("Alice", "QmAvatar");

        vm.prank(alice);
        vm.expectRevert(CampusEquipmentEscrow.AlreadyRegistered.selector);
        escrow.registerUser("AliceAgain", "QmAvatar2");
    }

    function test_UnregisteredCannotListOrBook() public {
        vm.prank(alice);
        vm.expectRevert(CampusEquipmentEscrow.NotRegistered.selector);
        escrow.createListing(RENTAL_FEE, DEPOSIT, "QmDetails");

        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();

        vm.prank(charlie);
        vm.expectRevert(CampusEquipmentEscrow.NotRegistered.selector);
        escrow.bookEquipment{value: TOTAL_ESCROW}(
            listingId,
            uint64(block.timestamp + 1 hours),
            uint64(block.timestamp + 2 hours)
        );
    }

    function test_RegisteredUserCanBeOwnerAndBorrowerAcrossBookings() public {
        _registerAliceAndBob();
        uint256 aliceListing = _createDefaultListing();

        vm.prank(bob);
        uint256 bobListing = escrow.createListing(0.05 ether, 0.15 ether, "QmBobTripod");

        // Bob borrows Alice's gear
        _bookDefaultListing(aliceListing, 1 hours, 3 hours);

        // Alice borrows Bob's gear
        vm.prank(alice);
        uint256 aliceBooking = escrow.bookEquipment{value: 0.20 ether}(
            bobListing,
            uint64(block.timestamp + 1 hours),
            uint64(block.timestamp + 4 hours)
        );

        CampusEquipmentEscrow.Booking memory b = escrow.getBooking(aliceBooking);
        assertEq(b.owner, bob, "bob is owner");
        assertEq(b.borrower, alice, "alice is borrower");
    }

    // ─────────────────────── Listing & Exact Payment ───────────────────────

    function test_CreateListingValidation() public {
        _registerAliceAndBob();

        vm.prank(alice);
        vm.expectRevert(CampusEquipmentEscrow.InvalidFeeOrDeposit.selector);
        escrow.createListing(0, DEPOSIT, "QmDetails");

        vm.prank(alice);
        vm.expectRevert(CampusEquipmentEscrow.InvalidFeeOrDeposit.selector);
        escrow.createListing(RENTAL_FEE, 0, "QmDetails");

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(CampusEquipmentEscrow.EmptyInput.selector, "ipfsDetailsCID")
        );
        escrow.createListing(RENTAL_FEE, DEPOSIT, "");
    }

    function test_BookConstraintsExactPaymentDeadlinesSelfAndDoubleBook() public {
        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();
        uint64 pickup = uint64(block.timestamp + 1 hours);
        uint64 ret = uint64(block.timestamp + 3 hours);

        // Owner cannot book own listing
        vm.prank(alice);
        vm.expectRevert(CampusEquipmentEscrow.CannotBookOwnListing.selector);
        escrow.bookEquipment{value: TOTAL_ESCROW}(listingId, pickup, ret);

        // Underpayment reverts
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.ExactPaymentRequired.selector,
                TOTAL_ESCROW,
                TOTAL_ESCROW - 1
            )
        );
        escrow.bookEquipment{value: TOTAL_ESCROW - 1}(listingId, pickup, ret);

        // Overpayment reverts
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.ExactPaymentRequired.selector,
                TOTAL_ESCROW,
                TOTAL_ESCROW + 1
            )
        );
        escrow.bookEquipment{value: TOTAL_ESCROW + 1}(listingId, pickup, ret);

        // Invalid deadlines revert (pickup <= now, or return <= pickup)
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.InvalidDeadlines.selector,
                uint64(block.timestamp),
                ret,
                block.timestamp
            )
        );
        escrow.bookEquipment{value: TOTAL_ESCROW}(listingId, uint64(block.timestamp), ret);

        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.InvalidDeadlines.selector,
                pickup,
                pickup,
                block.timestamp
            )
        );
        escrow.bookEquipment{value: TOTAL_ESCROW}(listingId, pickup, pickup);

        // Valid booking locks listing
        vm.prank(bob);
        escrow.bookEquipment{value: TOTAL_ESCROW}(listingId, pickup, ret);

        // Second booking on same listing reverts
        vm.prank(charlie);
        escrow.registerUser("Charlie", "QmCharlie");
        vm.prank(charlie);
        vm.expectRevert(
            abi.encodeWithSelector(CampusEquipmentEscrow.ListingNotAvailable.selector, listingId)
        );
        escrow.bookEquipment{value: TOTAL_ESCROW}(listingId, pickup, ret);
    }

    // ─────────────────────── Normal End-to-End Settlement ───────────────────────

    function test_NormalFlowReferenceMathAndPullWithdrawals() public {
        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();
        uint256 bookingId = _bookDefaultListing(listingId, 1 hours, 3 hours);

        // Pickup before deadline
        vm.prank(bob);
        escrow.confirmPickup(bookingId);
        assertEq(
            uint256(escrow.getBooking(bookingId).status),
            uint256(CampusEquipmentEscrow.BookingStatus.InUse),
            "booking should be InUse"
        );

        // Report return (even late is permitted while InUse and undisputed)
        vm.warp(block.timestamp + 4 hours);
        vm.prank(bob);
        escrow.reportReturn(bookingId, "QmReturnPhoto1");

        CampusEquipmentEscrow.Booking memory reported = escrow.getBooking(bookingId);
        assertEq(
            uint256(reported.status),
            uint256(CampusEquipmentEscrow.BookingStatus.ReturnReported),
            "booking ReturnReported"
        );
        assertEq(reported.returnReported, true, "returnReported flag true");
        assertEq(reported.ipfsReturnCID, "QmReturnPhoto1", "return CID stored");

        // Non-owner cannot approve return
        vm.prank(bob);
        vm.expectRevert(CampusEquipmentEscrow.UnauthorizedActor.selector);
        escrow.approveReturn(bookingId);

        // Owner approves return -> exact spec reference example
        vm.prank(alice);
        escrow.approveReturn(bookingId);

        assertEq(escrow.withdrawableBalances(coordinator), 0.0004 ether, "coordinator 2% fee");
        assertEq(escrow.withdrawableBalances(alice), 0.0196 ether, "owner net rental fee");
        assertEq(escrow.withdrawableBalances(bob), 0.08 ether, "borrower full deposit refund");
        assertEq(
            escrow.withdrawableBalances(coordinator) +
                escrow.withdrawableBalances(alice) +
                escrow.withdrawableBalances(bob),
            TOTAL_ESCROW,
            "credits must sum exactly to locked escrow"
        );

        CampusEquipmentEscrow.Listing memory listingAfter = escrow.getListing(listingId);
        assertEq(
            uint256(listingAfter.status),
            uint256(CampusEquipmentEscrow.ListingStatus.Available),
            "listing restored to Available"
        );
        assertEq(listingAfter.activeBookingId, 0, "activeBookingId cleared");

        // Pull-payments in separate transactions
        uint256 coordBefore = coordinator.balance;
        vm.prank(coordinator);
        escrow.claimFunds();
        assertEq(coordinator.balance - coordBefore, 0.0004 ether, "coordinator received ETH");
        assertEq(escrow.withdrawableBalances(coordinator), 0, "coordinator balance reset");

        uint256 aliceBefore = alice.balance;
        vm.prank(alice);
        escrow.claimFunds();
        assertEq(alice.balance - aliceBefore, 0.0196 ether, "alice received ETH");
        assertEq(escrow.withdrawableBalances(alice), 0, "alice balance reset");

        uint256 bobBefore = bob.balance;
        vm.prank(bob);
        escrow.claimFunds();
        assertEq(bob.balance - bobBefore, 0.08 ether, "bob received ETH");
        assertEq(escrow.withdrawableBalances(bob), 0, "bob balance reset");

        // Second claim reverts
        vm.prank(bob);
        vm.expectRevert(CampusEquipmentEscrow.NothingToWithdraw.selector);
        escrow.claimFunds();

        assertEq(address(escrow).balance, 0, "contract balance drained cleanly");
    }

    // ─────────────────────── Cancel & Expiry Flows ───────────────────────

    function test_CancelBookingBeforePickupDeadline() public {
        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();
        uint256 bookingId = _bookDefaultListing(listingId, 1 hours, 3 hours);

        // Owner cannot cancel
        vm.prank(alice);
        vm.expectRevert(CampusEquipmentEscrow.UnauthorizedActor.selector);
        escrow.cancelBooking(bookingId);

        // Borrower cancels before pickupDeadline
        vm.prank(bob);
        escrow.cancelBooking(bookingId);

        assertEq(
            uint256(escrow.getBooking(bookingId).status),
            uint256(CampusEquipmentEscrow.BookingStatus.Cancelled),
            "status Cancelled"
        );
        assertEq(
            uint256(escrow.getListing(listingId).status),
            uint256(CampusEquipmentEscrow.ListingStatus.Available),
            "listing Available again"
        );
        assertEq(escrow.withdrawableBalances(bob), TOTAL_ESCROW, "full refund credited");
    }

    function test_ExpireBookingAtOrAfterPickupDeadline() public {
        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();
        uint256 bookingId = _bookDefaultListing(listingId, 1 hours, 3 hours);
        uint64 pickupDeadline = escrow.getBooking(bookingId).pickupDeadline;

        // Cannot expire before deadline
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.PickupDeadlineNotReached.selector,
                pickupDeadline,
                block.timestamp
            )
        );
        escrow.expireBooking(bookingId);

        // Warp exactly to pickupDeadline
        vm.warp(pickupDeadline);

        // Pickup and cancel now revert
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.PickupDeadlinePassed.selector,
                pickupDeadline,
                block.timestamp
            )
        );
        escrow.confirmPickup(bookingId);

        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.PickupDeadlinePassed.selector,
                pickupDeadline,
                block.timestamp
            )
        );
        escrow.cancelBooking(bookingId);

        // Unrelated third party cannot expire
        vm.prank(charlie);
        vm.expectRevert(CampusEquipmentEscrow.UnauthorizedActor.selector);
        escrow.expireBooking(bookingId);

        // Owner expires booking at pickupDeadline
        vm.prank(alice);
        escrow.expireBooking(bookingId);

        assertEq(
            uint256(escrow.getBooking(bookingId).status),
            uint256(CampusEquipmentEscrow.BookingStatus.Expired),
            "status Expired"
        );
        assertEq(
            uint256(escrow.getListing(listingId).status),
            uint256(CampusEquipmentEscrow.ListingStatus.Available),
            "listing Available"
        );
        assertEq(escrow.withdrawableBalances(bob), TOTAL_ESCROW, "borrower full refund");
    }

    // ─────────────────────── Dispute & Arbitration ───────────────────────

    function test_PostReturnDisputePartialAwardAndListingRestored() public {
        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();
        uint256 bookingId = _bookDefaultListing(listingId, 1 hours, 3 hours);

        vm.prank(bob);
        escrow.confirmPickup(bookingId);

        vm.prank(bob);
        escrow.reportReturn(bookingId, "QmReturnProof");

        // Owner opens dispute with evidence CID
        vm.prank(alice);
        escrow.openDispute(bookingId, "QmDamageEvidence");

        // Normal approval is now blocked
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.InvalidBookingState.selector,
                CampusEquipmentEscrow.BookingStatus.Disputed,
                CampusEquipmentEscrow.BookingStatus.ReturnReported
            )
        );
        escrow.approveReturn(bookingId);

        // Non-coordinator cannot resolve
        vm.prank(alice);
        vm.expectRevert(CampusEquipmentEscrow.OnlyCoordinator.selector);
        escrow.resolveDispute(bookingId, 0.03 ether);

        // Award above deposit reverts
        vm.prank(coordinator);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.InvalidDepositAward.selector,
                DEPOSIT + 1,
                DEPOSIT
            )
        );
        escrow.resolveDispute(bookingId, DEPOSIT + 1);

        // Coordinator awards 0.03 ETH of the 0.08 ETH deposit to Owner
        vm.prank(coordinator);
        escrow.resolveDispute(bookingId, 0.03 ether);

        assertEq(escrow.withdrawableBalances(coordinator), 0.0004 ether, "coordinator 2%");
        assertEq(
            escrow.withdrawableBalances(alice),
            0.0196 ether + 0.03 ether,
            "owner net rent + partial award"
        );
        assertEq(escrow.withdrawableBalances(bob), 0.05 ether, "borrower remaining deposit");
        assertEq(
            escrow.withdrawableBalances(coordinator) +
                escrow.withdrawableBalances(alice) +
                escrow.withdrawableBalances(bob),
            TOTAL_ESCROW,
            "exact escrow sum preserved"
        );
        assertEq(
            uint256(escrow.getListing(listingId).status),
            uint256(CampusEquipmentEscrow.ListingStatus.Available),
            "listing restored on post-return dispute"
        );
    }

    function test_PostReturnDisputeCanBeOpenedByBorrower() public {
        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();
        uint256 bookingId = _bookDefaultListing(listingId, 1 hours, 3 hours);

        vm.prank(bob);
        escrow.confirmPickup(bookingId);
        vm.prank(bob);
        escrow.reportReturn(bookingId, "QmReturnProof");

        // Borrower opens dispute when owner stalls approval
        vm.prank(bob);
        escrow.openDispute(bookingId, "QmBorrowerEvidence");

        // Coordinator awards 0 to owner -> full deposit back to borrower
        vm.prank(coordinator);
        escrow.resolveDispute(bookingId, 0);

        assertEq(escrow.withdrawableBalances(alice), 0.0196 ether, "owner net rent only");
        assertEq(escrow.withdrawableBalances(bob), 0.08 ether, "borrower full deposit");
        assertEq(
            uint256(escrow.getListing(listingId).status),
            uint256(CampusEquipmentEscrow.ListingStatus.Available),
            "listing restored"
        );
    }

    function test_NonReturnDisputeEnforcesFullDepositAndKeepsListingUnavailable() public {
        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();
        uint256 bookingId = _bookDefaultListing(listingId, 1 hours, 3 hours);
        uint64 returnDeadline = escrow.getBooking(bookingId).returnDeadline;

        vm.prank(bob);
        escrow.confirmPickup(bookingId);

        // Owner cannot open non-return dispute at or before returnDeadline
        vm.warp(returnDeadline);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.ReturnDeadlineNotPassed.selector,
                returnDeadline,
                block.timestamp
            )
        );
        escrow.openDispute(bookingId, "QmNonReturnEvidence");

        // Borrower cannot open non-return dispute while InUse
        vm.warp(returnDeadline + 1);
        vm.prank(bob);
        vm.expectRevert(CampusEquipmentEscrow.UnauthorizedActor.selector);
        escrow.openDispute(bookingId, "QmFakeEvidence");

        // Owner opens non-return dispute after returnDeadline
        vm.prank(alice);
        escrow.openDispute(bookingId, "QmNonReturnEvidence");

        // Borrower can no longer reportReturn once disputed
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.InvalidBookingState.selector,
                CampusEquipmentEscrow.BookingStatus.Disputed,
                CampusEquipmentEscrow.BookingStatus.InUse
            )
        );
        escrow.reportReturn(bookingId, "QmTooLate");

        // Coordinator cannot award partial deposit in non-return case
        vm.prank(coordinator);
        vm.expectRevert(
            abi.encodeWithSelector(
                CampusEquipmentEscrow.NonReturnRequiresFullDeposit.selector,
                DEPOSIT - 1,
                DEPOSIT
            )
        );
        escrow.resolveDispute(bookingId, DEPOSIT - 1);

        // Full deposit award succeeds and listing stays Unavailable
        vm.prank(coordinator);
        escrow.resolveDispute(bookingId, DEPOSIT);

        assertEq(escrow.withdrawableBalances(coordinator), 0.0004 ether, "coordinator 2%");
        assertEq(
            escrow.withdrawableBalances(alice),
            0.0196 ether + DEPOSIT,
            "owner net rent + full deposit"
        );
        assertEq(escrow.withdrawableBalances(bob), 0, "borrower gets 0 deposit");
        assertEq(
            uint256(escrow.getListing(listingId).status),
            uint256(CampusEquipmentEscrow.ListingStatus.Unavailable),
            "listing MUST stay Unavailable on non-return"
        );
        assertEq(escrow.getListing(listingId).activeBookingId, 0, "activeBookingId cleared");
    }

    // ─────────────────────── Reentrancy & Read Helpers ───────────────────────

    function test_ClaimFundsIsReentrancySafe() public {
        _registerAliceAndBob();
        uint256 listingId = _createDefaultListing();

        ReentrantBorrower attacker = new ReentrantBorrower(escrow);
        vm.deal(address(attacker), 2 ether);
        attacker.register();

        uint256 bookingId = attacker.book{value: TOTAL_ESCROW}(
            listingId,
            uint64(block.timestamp + 1 hours),
            uint64(block.timestamp + 2 hours)
        );
        attacker.cancel(bookingId);

        // Fund escrow with another booking so contract has extra ETH to steal if vulnerable
        uint256 secondListing = _createDefaultListing();
        _bookDefaultListing(secondListing, 1 hours, 2 hours);

        uint256 attackerBefore = address(attacker).balance;
        attacker.attackClaim();

        assertEq(attacker.reenterAttempts(), 1, "reentrancy was attempted");
        assertEq(attacker.reenterSucceeded(), false, "reentrancy must fail");
        assertEq(
            address(attacker).balance - attackerBefore,
            TOTAL_ESCROW,
            "attacker only withdrew their exact refund once"
        );
        assertEq(escrow.withdrawableBalances(address(attacker)), 0, "attacker balance zeroed");
    }

    function test_GetAllListingsAndBookings() public {
        _registerAliceAndBob();
        uint256 l1 = _createDefaultListing();
        uint256 l2 = _createDefaultListing();
        _bookDefaultListing(l1, 1 hours, 2 hours);

        CampusEquipmentEscrow.Listing[] memory listings = escrow.getAllListings();
        assertEq(listings.length, 2, "two listings");
        assertEq(listings[0].id, l1, "listing 1 id");
        assertEq(listings[1].id, l2, "listing 2 id");

        CampusEquipmentEscrow.Booking[] memory bookings = escrow.getAllBookings();
        assertEq(bookings.length, 1, "one booking");
        assertEq(bookings[0].listingId, l1, "booking references l1");
    }
}
