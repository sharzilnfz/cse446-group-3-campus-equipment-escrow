// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title CampusEquipmentEscrow
/// @notice Decentralized campus equipment rental and escrow settlement contract.
///         Stores only IPFS CIDs on-chain and settles ETH strictly via pull-payments.
contract CampusEquipmentEscrow {
    uint256 public constant PROTOCOL_FEE_BPS = 200; // 2%
    uint256 public constant BPS_DENOMINATOR = 10_000;

    address public immutable coordinator;

    enum ListingStatus {
        Available,
        Unavailable
    }

    enum BookingStatus {
        Booked,
        InUse,
        ReturnReported,
        Disputed,
        Resolved,
        Cancelled,
        Expired
    }

    struct UserProfile {
        string name;
        string ipfsAvatarCID;
        bool registered;
    }

    struct Listing {
        uint256 id;
        address owner;
        uint256 rentalFee;
        uint256 deposit;
        string ipfsDetailsCID;
        ListingStatus status;
        uint256 activeBookingId;
    }

    struct Booking {
        uint256 id;
        uint256 listingId;
        address owner;
        address borrower;
        uint256 rentalFee;
        uint256 deposit;
        uint64 pickupDeadline;
        uint64 returnDeadline;
        BookingStatus status;
        bool returnReported;
        string ipfsReturnCID;
        string ipfsEvidenceCID;
        address disputeOpenedBy;
        uint256 ownerDepositAward;
    }

    uint256 public listingCount;
    uint256 public bookingCount;

    mapping(address => UserProfile) private _users;
    mapping(uint256 => Listing) private _listings;
    mapping(uint256 => Booking) private _bookings;
    mapping(address => uint256) public withdrawableBalances;

    // ───────────────────────────── Custom Errors ─────────────────────────────

    error CoordinatorRestricted();
    error OnlyCoordinator();
    error AlreadyRegistered();
    error NotRegistered();
    error EmptyInput(string field);
    error InvalidFeeOrDeposit();
    error ListingNotFound(uint256 listingId);
    error ListingNotAvailable(uint256 listingId);
    error CannotBookOwnListing();
    error InvalidDeadlines(uint64 pickupDeadline, uint64 returnDeadline, uint256 currentTime);
    error ExactPaymentRequired(uint256 expected, uint256 sent);
    error BookingNotFound(uint256 bookingId);
    error UnauthorizedActor();
    error InvalidBookingState(BookingStatus current, BookingStatus expected);
    error PickupDeadlinePassed(uint64 pickupDeadline, uint256 currentTime);
    error PickupDeadlineNotReached(uint64 pickupDeadline, uint256 currentTime);
    error ReturnDeadlineNotPassed(uint64 returnDeadline, uint256 currentTime);
    error InvalidDepositAward(uint256 award, uint256 deposit);
    error NonReturnRequiresFullDeposit(uint256 award, uint256 deposit);
    error NothingToWithdraw();
    error EthTransferFailed();

    // ──────────────────────────────── Events ─────────────────────────────────

    event UserRegistered(address indexed user, string name, string ipfsAvatarCID);

    event ListingCreated(
        uint256 indexed listingId,
        address indexed owner,
        uint256 rentalFee,
        uint256 deposit,
        string ipfsDetailsCID
    );

    event BookingCreated(
        uint256 indexed bookingId,
        uint256 indexed listingId,
        address indexed borrower,
        address owner,
        uint256 rentalFee,
        uint256 deposit,
        uint64 pickupDeadline,
        uint64 returnDeadline
    );

    event PickupConfirmed(
        uint256 indexed bookingId,
        uint256 indexed listingId,
        address indexed borrower
    );

    event BookingCancelled(
        uint256 indexed bookingId,
        uint256 indexed listingId,
        address indexed borrower,
        uint256 refundAmount
    );

    event BookingExpired(
        uint256 indexed bookingId,
        uint256 indexed listingId,
        address indexed triggeredBy,
        uint256 refundAmount
    );

    event ReturnReported(
        uint256 indexed bookingId,
        uint256 indexed listingId,
        address indexed borrower,
        string ipfsReturnCID
    );

    event ReturnApproved(
        uint256 indexed bookingId,
        uint256 indexed listingId,
        uint256 coordinatorFee,
        uint256 ownerPayout,
        uint256 borrowerRefund
    );

    event DisputeOpened(
        uint256 indexed bookingId,
        uint256 indexed listingId,
        address indexed openedBy,
        bool returnWasReported,
        string ipfsEvidenceCID
    );

    event DisputeResolved(
        uint256 indexed bookingId,
        uint256 indexed listingId,
        uint256 coordinatorFee,
        uint256 ownerPayout,
        uint256 borrowerRefund,
        uint256 ownerDepositAward,
        bool listingRestored
    );

    event FundsClaimed(address indexed account, uint256 amount);

    // ─────────────────────────────── Modifiers ───────────────────────────────

    modifier onlyCoordinator() {
        if (msg.sender != coordinator) revert OnlyCoordinator();
        _;
    }

    modifier onlyRegisteredUser() {
        if (msg.sender == coordinator) revert CoordinatorRestricted();
        if (!_users[msg.sender].registered) revert NotRegistered();
        _;
    }

    // ────────────────────────────── Constructor ──────────────────────────────

    constructor() {
        coordinator = msg.sender;
    }

    // ─────────────────────────── User Registration ───────────────────────────

    function registerUser(string calldata name, string calldata ipfsAvatarCID) external {
        if (msg.sender == coordinator) revert CoordinatorRestricted();
        if (_users[msg.sender].registered) revert AlreadyRegistered();
        if (bytes(name).length == 0) revert EmptyInput("name");
        if (bytes(ipfsAvatarCID).length == 0) revert EmptyInput("ipfsAvatarCID");

        _users[msg.sender] = UserProfile({
            name: name,
            ipfsAvatarCID: ipfsAvatarCID,
            registered: true
        });

        emit UserRegistered(msg.sender, name, ipfsAvatarCID);
    }

    // ─────────────────────────────── Listings ────────────────────────────────

    function createListing(
        uint256 rentalFee,
        uint256 deposit,
        string calldata ipfsDetailsCID
    ) external onlyRegisteredUser returns (uint256 listingId) {
        if (rentalFee == 0 || deposit == 0) revert InvalidFeeOrDeposit();
        if (bytes(ipfsDetailsCID).length == 0) revert EmptyInput("ipfsDetailsCID");

        listingId = ++listingCount;
        _listings[listingId] = Listing({
            id: listingId,
            owner: msg.sender,
            rentalFee: rentalFee,
            deposit: deposit,
            ipfsDetailsCID: ipfsDetailsCID,
            status: ListingStatus.Available,
            activeBookingId: 0
        });

        emit ListingCreated(listingId, msg.sender, rentalFee, deposit, ipfsDetailsCID);
    }

    // ──────────────────────────── Book & Escrow ──────────────────────────────

    function bookEquipment(
        uint256 listingId,
        uint64 pickupDeadline,
        uint64 returnDeadline
    ) external payable onlyRegisteredUser returns (uint256 bookingId) {
        Listing storage listing = _requireListing(listingId);
        if (listing.status != ListingStatus.Available) {
            revert ListingNotAvailable(listingId);
        }
        if (listing.owner == msg.sender) revert CannotBookOwnListing();
        if (pickupDeadline <= block.timestamp || returnDeadline <= pickupDeadline) {
            revert InvalidDeadlines(pickupDeadline, returnDeadline, block.timestamp);
        }

        uint256 expectedPayment = listing.rentalFee + listing.deposit;
        if (msg.value != expectedPayment) {
            revert ExactPaymentRequired(expectedPayment, msg.value);
        }

        bookingId = ++bookingCount;
        _bookings[bookingId] = Booking({
            id: bookingId,
            listingId: listingId,
            owner: listing.owner,
            borrower: msg.sender,
            rentalFee: listing.rentalFee,
            deposit: listing.deposit,
            pickupDeadline: pickupDeadline,
            returnDeadline: returnDeadline,
            status: BookingStatus.Booked,
            returnReported: false,
            ipfsReturnCID: "",
            ipfsEvidenceCID: "",
            disputeOpenedBy: address(0),
            ownerDepositAward: 0
        });

        listing.status = ListingStatus.Unavailable;
        listing.activeBookingId = bookingId;

        emit BookingCreated(
            bookingId,
            listingId,
            msg.sender,
            listing.owner,
            listing.rentalFee,
            listing.deposit,
            pickupDeadline,
            returnDeadline
        );
    }

    // ───────────────────── Pickup, Cancellation & Expiry ─────────────────────

    function confirmPickup(uint256 bookingId) external {
        Booking storage booking = _requireBooking(bookingId);
        if (msg.sender != booking.borrower) revert UnauthorizedActor();
        if (booking.status != BookingStatus.Booked) {
            revert InvalidBookingState(booking.status, BookingStatus.Booked);
        }
        if (block.timestamp >= booking.pickupDeadline) {
            revert PickupDeadlinePassed(booking.pickupDeadline, block.timestamp);
        }

        booking.status = BookingStatus.InUse;
        emit PickupConfirmed(bookingId, booking.listingId, msg.sender);
    }

    function cancelBooking(uint256 bookingId) external {
        Booking storage booking = _requireBooking(bookingId);
        if (msg.sender != booking.borrower) revert UnauthorizedActor();
        if (booking.status != BookingStatus.Booked) {
            revert InvalidBookingState(booking.status, BookingStatus.Booked);
        }
        if (block.timestamp >= booking.pickupDeadline) {
            revert PickupDeadlinePassed(booking.pickupDeadline, block.timestamp);
        }

        uint256 refundAmount = booking.rentalFee + booking.deposit;
        booking.status = BookingStatus.Cancelled;
        _releaseListing(booking.listingId);
        withdrawableBalances[booking.borrower] += refundAmount;

        emit BookingCancelled(bookingId, booking.listingId, booking.borrower, refundAmount);
    }

    function expireBooking(uint256 bookingId) external {
        Booking storage booking = _requireBooking(bookingId);
        if (msg.sender != booking.owner && msg.sender != booking.borrower) {
            revert UnauthorizedActor();
        }
        if (booking.status != BookingStatus.Booked) {
            revert InvalidBookingState(booking.status, BookingStatus.Booked);
        }
        if (block.timestamp < booking.pickupDeadline) {
            revert PickupDeadlineNotReached(booking.pickupDeadline, block.timestamp);
        }

        uint256 refundAmount = booking.rentalFee + booking.deposit;
        booking.status = BookingStatus.Expired;
        _releaseListing(booking.listingId);
        withdrawableBalances[booking.borrower] += refundAmount;

        emit BookingExpired(bookingId, booking.listingId, msg.sender, refundAmount);
    }

    // ───────────────────── Return & Normal Settlement ────────────────────────

    function reportReturn(uint256 bookingId, string calldata ipfsReturnCID) external {
        Booking storage booking = _requireBooking(bookingId);
        if (msg.sender != booking.borrower) revert UnauthorizedActor();
        if (booking.status != BookingStatus.InUse) {
            revert InvalidBookingState(booking.status, BookingStatus.InUse);
        }
        if (bytes(ipfsReturnCID).length == 0) revert EmptyInput("ipfsReturnCID");

        booking.ipfsReturnCID = ipfsReturnCID;
        booking.returnReported = true;
        booking.status = BookingStatus.ReturnReported;

        emit ReturnReported(bookingId, booking.listingId, msg.sender, ipfsReturnCID);
    }

    function approveReturn(uint256 bookingId) external {
        Booking storage booking = _requireBooking(bookingId);
        if (msg.sender != booking.owner) revert UnauthorizedActor();
        if (booking.status != BookingStatus.ReturnReported) {
            revert InvalidBookingState(booking.status, BookingStatus.ReturnReported);
        }

        (uint256 platformFee, uint256 ownerCredit, uint256 borrowerCredit) =
            _settleEscrow(booking, 0);

        booking.status = BookingStatus.Resolved;
        _releaseListing(booking.listingId);

        emit ReturnApproved(
            bookingId,
            booking.listingId,
            platformFee,
            ownerCredit,
            borrowerCredit
        );
    }

    // ──────────────────────── Dispute & Arbitration ──────────────────────────

    function openDispute(uint256 bookingId, string calldata ipfsEvidenceCID) external {
        Booking storage booking = _requireBooking(bookingId);
        if (bytes(ipfsEvidenceCID).length == 0) revert EmptyInput("ipfsEvidenceCID");

        if (booking.status == BookingStatus.ReturnReported) {
            if (msg.sender != booking.owner && msg.sender != booking.borrower) {
                revert UnauthorizedActor();
            }
        } else if (booking.status == BookingStatus.InUse) {
            if (msg.sender != booking.owner) revert UnauthorizedActor();
            if (block.timestamp <= booking.returnDeadline) {
                revert ReturnDeadlineNotPassed(booking.returnDeadline, block.timestamp);
            }
        } else {
            revert InvalidBookingState(booking.status, BookingStatus.ReturnReported);
        }

        booking.status = BookingStatus.Disputed;
        booking.ipfsEvidenceCID = ipfsEvidenceCID;
        booking.disputeOpenedBy = msg.sender;

        emit DisputeOpened(
            bookingId,
            booking.listingId,
            msg.sender,
            booking.returnReported,
            ipfsEvidenceCID
        );
    }

    function resolveDispute(
        uint256 bookingId,
        uint256 ownerDepositAward
    ) external onlyCoordinator {
        Booking storage booking = _requireBooking(bookingId);
        if (booking.status != BookingStatus.Disputed) {
            revert InvalidBookingState(booking.status, BookingStatus.Disputed);
        }

        if (booking.returnReported) {
            if (ownerDepositAward > booking.deposit) {
                revert InvalidDepositAward(ownerDepositAward, booking.deposit);
            }
        } else {
            if (ownerDepositAward != booking.deposit) {
                revert NonReturnRequiresFullDeposit(ownerDepositAward, booking.deposit);
            }
        }

        (uint256 platformFee, uint256 ownerCredit, uint256 borrowerCredit) =
            _settleEscrow(booking, ownerDepositAward);

        booking.ownerDepositAward = ownerDepositAward;
        booking.status = BookingStatus.Resolved;

        bool listingRestored = booking.returnReported;
        if (listingRestored) {
            _releaseListing(booking.listingId);
        } else {
            _listings[booking.listingId].activeBookingId = 0;
        }

        emit DisputeResolved(
            bookingId,
            booking.listingId,
            platformFee,
            ownerCredit,
            borrowerCredit,
            ownerDepositAward,
            listingRestored
        );
    }

    // ──────────────────────── Pull-Payment Withdrawal ────────────────────────

    function claimFunds() external {
        uint256 amount = withdrawableBalances[msg.sender];
        if (amount == 0) revert NothingToWithdraw();

        withdrawableBalances[msg.sender] = 0;

        (bool success, ) = payable(msg.sender).call{value: amount}("");
        if (!success) revert EthTransferFailed();

        emit FundsClaimed(msg.sender, amount);
    }

    // ────────────────────────── Read-Only Getters ────────────────────────────

    function getUser(address account) external view returns (UserProfile memory) {
        return _users[account];
    }

    function getRole(address account) external view returns (string memory) {
        if (account == coordinator) return "COORDINATOR";
        if (_users[account].registered) return "REGISTERED";
        return "UNREGISTERED";
    }

    function getListing(uint256 listingId) external view returns (Listing memory) {
        return _requireListing(listingId);
    }

    function getAllListings() external view returns (Listing[] memory items) {
        items = new Listing[](listingCount);
        for (uint256 i = 0; i < listingCount; i++) {
            items[i] = _listings[i + 1];
        }
    }

    function getBooking(uint256 bookingId) external view returns (Booking memory) {
        return _requireBooking(bookingId);
    }

    function getAllBookings() external view returns (Booking[] memory items) {
        items = new Booking[](bookingCount);
        for (uint256 i = 0; i < bookingCount; i++) {
            items[i] = _bookings[i + 1];
        }
    }

    function getWithdrawableBalance(address account) external view returns (uint256) {
        return withdrawableBalances[account];
    }

    // ────────────────────────── Internal Helpers ─────────────────────────────

    function _requireListing(uint256 listingId) internal view returns (Listing storage listing) {
        if (listingId == 0 || listingId > listingCount) revert ListingNotFound(listingId);
        listing = _listings[listingId];
    }

    function _requireBooking(uint256 bookingId) internal view returns (Booking storage booking) {
        if (bookingId == 0 || bookingId > bookingCount) revert BookingNotFound(bookingId);
        booking = _bookings[bookingId];
    }

    function _releaseListing(uint256 listingId) internal {
        Listing storage listing = _listings[listingId];
        listing.status = ListingStatus.Available;
        listing.activeBookingId = 0;
    }

    function _settleEscrow(
        Booking storage booking,
        uint256 ownerDepositAward
    ) internal returns (uint256 platformFee, uint256 ownerCredit, uint256 borrowerCredit) {
        platformFee = (booking.rentalFee * PROTOCOL_FEE_BPS) / BPS_DENOMINATOR;
        ownerCredit = (booking.rentalFee - platformFee) + ownerDepositAward;
        borrowerCredit = booking.deposit - ownerDepositAward;

        withdrawableBalances[coordinator] += platformFee;
        withdrawableBalances[booking.owner] += ownerCredit;
        withdrawableBalances[booking.borrower] += borrowerCredit;
    }
}
