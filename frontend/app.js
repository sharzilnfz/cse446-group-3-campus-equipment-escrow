(() => {
  const { ethers, ESCROW_CONFIG: config, EscrowIPFS: ipfs, ethereum } = window;
  const $ = (id) => document.getElementById(id);
  const dialog = $("dialog");
  const rpc = new ethers.JsonRpcProvider(config.rpcUrl, config.chainId, { cacheTimeout: -1 });
  const escrow = new ethers.Contract(config.contractAddress, config.abi, rpc);
  const statusNames = ["Booked", "In use", "Return reported", "Disputed", "Resolved", "Cancelled", "Expired"];
  const [BOOKED, IN_USE, RETURN_REPORTED, DISPUTED, RESOLVED, CANCELLED, EXPIRED] = statusNames.map((_, i) => i);
  const sameWallet = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const shortAddress = (address) => `${address.slice(0, 6)}…${address.slice(-4)}`;
  const wallSeconds = () => Math.floor(Date.now() / 1000);
  const dateLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
  const eth = (wei) => ethers.formatEther(wei).replace(/\.0$/, "");
  const money = (wei) => `${eth(wei)} ETH`;
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

  const state = {
    wallet: { account: "", chain: null, role: "", user: null, balance: 0n },
    listings: [],
    bookings: [],
    profiles: new Map(),
    latestHash: null,
    chainClockOffset: 0,
    pendingClockOffset: null,
    filter: "all",
    sort: "newest",
    busy: false,
    ready: false,
  };
  const chainNow = () => wallSeconds() + Math.max(state.chainClockOffset, state.pendingClockOffset ?? -Infinity);
  const onTargetChain = () => state.wallet.chain === config.chainId;
  const canWrite = (role) => state.ready && onTargetChain() && state.wallet.role === role;
  const drafts = new Map();

  function escape(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    })[char]);
  }

  function metadataText(value) {
    return typeof value === "string" ? value : "";
  }

  function addressLabel(address) {
    const profile = state.profiles.get(address.toLowerCase());
    const name = profile?.name;
    return `<span title="${escape(address)}">${name ? escape(name) + " · " : ""}${shortAddress(address)}</span>`;
  }

  function cidLink(cid, label = "CID") {
    return ipfs.validCid(cid)
      ? `<p class="cid-row"><span>${escape(label)}</span> <a data-cid-link="${cid}" href="${escape(ipfs.gateway + cid)}" title="${cid}" target="_blank" rel="noopener noreferrer">${cid}</a></p>`
      : (cid ? `<p class="cid-row">${escape(label)} ${escape(cid)}</p>` : "");
  }

  function media(cid, label, empty = "No photo") {
    return `<div class="media" ${ipfs.validCid(cid) ? `data-image="${cid}" data-alt="${escape(label)}"` : ""}>${escape(empty)}</div>`;
  }

  function hydrate(container) {
    for (const link of container.querySelectorAll("[data-cid-link]")) {
      ipfs.assetUrl(link.dataset.cidLink).then((url) => {
        link.href = url;
      });
    }
    for (const tile of container.querySelectorAll("[data-image]")) {
      ipfs.assetUrl(tile.dataset.image).then((url) => {
        if (!tile.isConnected) return;
        const image = new Image();
        image.alt = tile.dataset.alt;
        image.loading = "lazy";
        image.addEventListener("error", () => { tile.textContent = "Photo unavailable"; }, { once: true });
        image.src = url;
        tile.replaceChildren(image);
      });
    }
  }

  function renderWallet() {
    const { account, chain, role, user, balance } = state.wallet;
    const name = user?.name || ({
      COORDINATOR: "Coordinator",
      UNREGISTERED: "Unregistered wallet",
    }[role]) || (account ? "Connected wallet" : "Wallet disconnected");
    $("profile-name").textContent = name;
    $("profile-detail").innerHTML = account
      ? `${escape(shortAddress(account))}${role ? ` · <span class="wallet-role">${escape(role.toLowerCase())}</span>` : ""}${chain === null ? "" : " · Chain " + chain}`
      : (ethereum ? "" : "MetaMask required to transact");
    $("profile-detail").title = account;
    const avatar = $("profile-avatar");
    avatar.textContent = account ? name[0].toUpperCase() : "?";
    if (ipfs.validCid(user?.ipfsAvatarCID)) {
      ipfs.assetUrl(user.ipfsAvatarCID).then((url) => {
        if (state.wallet.user !== user) return;
        const image = new Image();
        image.alt = "";
        image.addEventListener("error", () => {
          if (state.wallet.user === user) avatar.textContent = name[0].toUpperCase();
        }, { once: true });
        image.src = url;
        avatar.replaceChildren(image);
      });
    }
    $("balance-value").textContent = account && role && state.ready ? money(balance) : "—";
    $("balance-value").title = account && role && state.ready ? `${balance} Wei` : "";
    $("claim-button").disabled = !state.ready || !onTargetChain() || balance === 0n || state.busy;
    $("wallet-button").textContent = account ? "Wallet connected" : ethereum ? "Connect MetaMask" : "MetaMask unavailable";
    $("wallet-button").disabled = !!account || !ethereum;
    const storageMode = ipfs.getSettings().mode;
    $("storage-button").textContent = storageMode === "pinata" ? "Storage · Pinata" : "Storage · Local dev";
    $("registration").hidden = !canWrite("UNREGISTERED");
    for (const input of $("register-form").elements) input.disabled = state.busy;
    $("new-listing").hidden = !canWrite("REGISTERED");
    $("new-listing").disabled = state.busy;
    $("arbitration").hidden = role !== "COORDINATOR";
    $("queue-link").hidden = role !== "COORDINATOR";
    const wrong = chain !== null && !onTargetChain();
    $("network-message").hidden = !wrong;
    $("network-message").innerHTML = wrong
      ? `<span>MetaMask is on chain ${chain}.</span><button class="button secondary" type="button" data-action="switch">Switch to Local Anvil (${config.chainId})</button>`
      : "";
    const mine = $("filters").querySelector('[data-filter="mine"]');
    mine.hidden = role !== "REGISTERED";
    if (mine.hidden && state.filter === "mine") state.filter = "all";
  }

  const sorters = {
    newest: (a, b) => compare(b.id, a.id),
    "fee-asc": (a, b) => compare(a.rentalFee, b.rentalFee),
    "fee-desc": (a, b) => compare(b.rentalFee, a.rentalFee),
    "deposit-asc": (a, b) => compare(a.deposit, b.deposit),
  };

  function renderListings() {
    const filters = {
      all: () => true,
      available: (item) => item.status === 0n,
      unavailable: (item) => item.status !== 0n,
      mine: (item) => sameWallet(item.owner, state.wallet.account),
    };
    const visible = state.listings
      .filter(({ item }) => filters[state.filter](item))
      .sort((a, b) => sorters[state.sort](a.item, b.item));
    for (const button of $("filters").querySelectorAll("[data-filter]")) {
      button.setAttribute("aria-pressed", String(button.dataset.filter === state.filter));
    }
    $("listing-count").textContent = state.ready
      ? `${visible.length} of ${state.listings.length} listings`
      : "Listings unavailable";
    const grid = $("listing-grid");
    grid.innerHTML = visible.map(({ item, details }) => {
      const available = item.status === 0n;
      const mine = sameWallet(item.owner, state.wallet.account);
      const title = metadataText(details?.title) || `Equipment #${item.id}`;
      const category = metadataText(details?.category);
      const description = metadataText(details?.description);
      const condition = metadataText(details?.conditionNotes);
      return `<article class="panel listing-card">
        <div class="listing-frame">
          ${media(details?.imageCID, title, details ? "No listing photo" : "Listing photo unavailable")}
          <span class="badge ${available ? "good" : ""}">${available ? "Available" : "Unavailable"}</span>
        </div>
        <div class="listing-body">
          <div><h3>${escape(title)}</h3><p class="metadata">Listing #${item.id}${category ? " · " + escape(category) : ""}</p></div>
          <p class="metadata">Owner ${addressLabel(item.owner)}${mine ? " (you)" : ""}</p>
          ${description ? `<p>${escape(description)}</p>` : ""}
          ${condition ? `<p class="metadata"><strong>Condition</strong> ${escape(condition)}</p>` : ""}
          <dl class="prices"><div><dt>Rental fee</dt><dd title="${item.rentalFee} Wei">${money(item.rentalFee)}</dd></div>
            <div><dt>Security deposit</dt><dd title="${item.deposit} Wei">${money(item.deposit)}</dd></div></dl>
          ${cidLink(item.ipfsDetailsCID, "Details CID")}
        </div>
        ${available && !mine && canWrite("REGISTERED")
          ? `<div class="listing-footer">${action("book", "Book equipment", item.id, "primary")}</div>` : ""}
      </article>`;
    }).join("") || `<div class="empty"><p>${
      !state.ready ? "Equipment listings could not be loaded."
        : state.listings.length ? "No equipment matches this filter." : "No equipment has been listed yet."
    }</p></div>`;
    hydrate(grid);
  }

  function settlement(booking, award) {
    const { rentalFee, deposit } = booking;
    if ([CANCELLED, EXPIRED].includes(Number(booking.status))) {
      return { fee: 0n, owner: 0n, borrower: rentalFee + deposit };
    }
    const fee = rentalFee * 200n / 10000n;
    return { fee, owner: rentalFee - fee + award, borrower: deposit - award };
  }

  function receipt(booking, award, preview = false) {
    const status = Number(booking.status);
    const closed = status >= RESOLVED;
    const { fee, owner, borrower } = settlement(booking, award);
    const rows = [
      ["Rental fee", booking.rentalFee],
      ["Security deposit", booking.deposit],
      ["2% protocol fee", fee],
      ["Owner net payout", owner],
      ["Borrower refund", borrower],
      [closed ? "Original escrow total" : "Total locked", booking.rentalFee + booking.deposit],
    ];
    const summary = closed ? "Credited at settlement"
      : preview ? "Credits if this split is approved"
      : status === DISPUTED && booking.returnReported ? "Projected with the full deposit refunded"
      : status === DISPUTED ? "Required credits for non-return"
      : "Projected credits on return approval";
    return `<div class="receipt"><h4 class="receipt-title">Split receipt</h4><p>${summary}</p><dl>
      ${rows.map(([label, value], index) =>
        `<div class="${index === rows.length - 1 ? "total" : index === 2 ? "payout-start" : ""}"><dt>${label}</dt><dd title="${value} Wei">${money(value)}</dd></div>`
      ).join("")}</dl></div>`;
  }

  function deadline(label, timestamp, active) {
    const date = new Date(Number(timestamp) * 1000);
    const valid = Number.isFinite(date.getTime());
    return `<div><dt>${label}</dt><dd><time datetime="${valid ? date.toISOString() : ""}">${valid ? dateLabel.format(date) : timestamp}</time>
      ${active ? `<span class="timer" data-deadline="${timestamp}"></span>` : ""}</dd></div>`;
  }

  function photo(label, cid, data, empty, listingPhoto = false) {
    const note = metadataText(listingPhoto ? data?.conditionNotes : data?.note);
    const imageCID = data?.imageCID || (!listingPhoto && !data ? cid : "");
    return `<figure>${media(imageCID, label, cid ? "Photo unavailable" : empty)}
      <figcaption><strong>${label}</strong>${note ? `<p class="photo-note">${escape(note)}</p>` : ""}
      ${cidLink(cid)}${data?.imageCID !== cid ? cidLink(data?.imageCID, "Image CID") : ""}</figcaption></figure>`;
  }

  function inspection(record, listing) {
    const { booking, returned, evidence } = record;
    return `<section class="inspection"><h4>Photo comparison</h4><div class="photo-grid">
      ${photo("Before rental", listing?.item.ipfsDetailsCID, listing?.details, "No listing photo", true)}
      ${photo("Return proof", booking.ipfsReturnCID, returned, "No return reported")}
      ${photo("Dispute evidence", booking.ipfsEvidenceCID, evidence, "No evidence submitted")}
    </div></section>`;
  }

  function action(method, label, id = "", style = "secondary", clock = "") {
    const timed = clock ? ` data-clock="${clock}"` : "";
    return `<button class="button ${style}" type="button" data-tx data-action="${method}" data-id="${id}"${timed}${state.busy ? " disabled" : ""}>${label}</button>`;
  }

  function bookingActions(booking) {
    if (!canWrite("REGISTERED")) return "";
    const owner = sameWallet(booking.owner, state.wallet.account);
    const borrower = sameWallet(booking.borrower, state.wallet.account);
    const status = Number(booking.status);
    const { id, pickupDeadline, returnDeadline } = booking;
    const buttons = [];
    if (status === BOOKED && (owner || borrower)) {
      if (borrower) {
        buttons.push(action("confirmPickup", "Confirm pickup", id, "primary", `before:${pickupDeadline}`));
        buttons.push(action("cancelBooking", "Cancel booking", id, "secondary", `before:${pickupDeadline}`));
      }
      buttons.push(action("expireBooking", "Expire booking", id, "secondary", `from:${pickupDeadline}`));
    }
    if (status === IN_USE) {
      if (borrower) buttons.push(action("reportReturn", "Report return", id, "primary"));
      if (owner) buttons.push(action("nonReturnDispute", "Open non-return dispute", id, "secondary", `after:${returnDeadline}`));
    }
    if (status === RETURN_REPORTED && (owner || borrower)) {
      if (owner) buttons.push(action("approveReturn", "Approve return", id, "primary"));
      buttons.push(action("openDispute", "Open dispute", id));
    }
    return buttons.length ? `<div class="actions">${buttons.join("")}</div>` : "";
  }

  const sliderSteps = (deposit) => deposit < 10000n ? deposit : 10000n;
  function readAward(raw, deposit) {
    try {
      const value = ethers.parseEther(raw.trim());
      if (value >= 0n && value <= deposit) return value;
    } catch {
      // An incomplete or out-of-range input stays visible while the coordinator edits it.
    }
    return null;
  }

  function disputeForm(booking) {
    const locked = !booking.returnReported;
    const deposit = booking.deposit;
    const raw = locked ? eth(deposit) : drafts.get(booking.id) ?? "0";
    return `<form class="arbitration" data-arbitration="${booking.id}">
      <div class="split-controls">
        <div class="split-head"><h4>Deposit split</h4>${locked ? '<span class="lock-state">100% locked</span>' : ""}</div>
        ${locked ? '<p class="notice warning">No return was reported. The owner receives the full deposit and the listing stays unavailable.</p>' : ""}
        <div class="split-readout">
          <div class="split-labels">
            <div>Owner<strong data-owner-share></strong></div>
            <div>Borrower<strong data-borrower-share></strong></div>
          </div>
          <div class="split-bar" aria-hidden="true"><span></span></div>
        </div>
        <label>Owner’s share of the security deposit
          <input name="split" type="range" min="0" max="${sliderSteps(deposit)}" step="1" ${locked ? "disabled" : ""}>
        </label>
        <label>Deposit awarded to owner (ETH)
          <input name="award" type="number" inputmode="decimal" min="0" max="${eth(deposit)}" step="any" value="${escape(raw)}" required ${locked ? "disabled" : ""}>
        </label>
        <p class="help" data-award-error role="status" hidden>Enter a valid ETH amount between 0 and ${eth(deposit)} with up to 18 decimal places.</p>
      </div>
      <div data-preview></div>
      <button class="button primary" type="submit">Resolve dispute</button>
    </form>`;
  }

  function updateDisputeForm(form, booking) {
    const { split, award } = form.elements;
    const value = booking.returnReported ? readAward(award.value, booking.deposit) : booking.deposit;
    const max = sliderSteps(booking.deposit);
    const steps = value === null ? 0n : (value * max + booking.deposit / 2n) / booking.deposit;
    split.value = String(steps);
    split.setAttribute("aria-valuetext", value === null ? "Invalid award" : money(value));
    form.querySelector(".split-bar").style.setProperty("--award-width", `${Number(steps) / Number(max) * 100}%`);
    form.querySelector("[data-owner-share]").textContent = value === null ? "—" : money(value);
    form.querySelector("[data-borrower-share]").textContent = value === null ? "—" : money(booking.deposit - value);
    form.querySelector("[data-award-error]").hidden = value !== null;
    form.querySelector("[data-preview]").innerHTML = value === null ? "" : receipt(booking, value, true);
    form.querySelector('[type="submit"]').disabled = state.busy || value === null;
  }

  function bookingProgress(booking) {
    const status = Number(booking.status);
    const disputed = status === DISPUTED || !!booking.ipfsEvidenceCID;
    const steps = [BOOKED];
    if (status === CANCELLED || status === EXPIRED) {
      steps.push(status);
    } else {
      steps.push(IN_USE);
      if (!disputed || booking.returnReported) steps.push(RETURN_REPORTED);
      if (disputed) steps.push(DISPUTED);
      steps.push(RESOLVED);
    }
    const current = steps.indexOf(status);
    return `<ol class="lifecycle" aria-label="Booking lifecycle">${steps.map((step, index) =>
      `<li${index === current ? ' aria-current="step"' : ""} class="${index < current ? "complete" : ""}">${statusNames[step]}</li>`
    ).join("")}</ol>`;
  }

  function renderBooking(record, listings, inQueue) {
    const { booking } = record;
    const listing = listings.get(booking.listingId);
    const status = Number(booking.status);
    const title = metadataText(listing?.details?.title) || `Equipment #${booking.listingId}`;
    const pendingAward = status === DISPUTED && !booking.returnReported ? booking.deposit : 0n;
    const award = status === RESOLVED ? booking.ownerDepositAward : pendingAward;
    const interactive = inQueue && canWrite("COORDINATOR");
    const showPhotos = status === RETURN_REPORTED || status === DISPUTED || (status === RESOLVED && booking.returnReported) || !!booking.ipfsEvidenceCID;
    return `<article class="panel booking-card" data-booking="${booking.id}">
      <div class="card-top"><div><p class="metadata">Booking #${booking.id} · Listing #${booking.listingId}</p><h3>${escape(title)}</h3></div>
        <span class="badge ${status === DISPUTED ? "alert" : status === RESOLVED ? "good" : ""}">${statusNames[status]}</span></div>
      <div class="parties"><span>Owner ${addressLabel(booking.owner)}</span><span>Borrower ${addressLabel(booking.borrower)}</span>
        ${booking.ipfsEvidenceCID ? `<span>Dispute opened by ${addressLabel(booking.disputeOpenedBy)}</span>` : ""}</div>
      ${bookingProgress(booking)}
      <div class="booking-overview${interactive ? " queue-overview" : ""}">
        <dl class="deadlines">${deadline("Pickup deadline", booking.pickupDeadline, status === BOOKED)}
          ${deadline("Return deadline", booking.returnDeadline, status <= IN_USE)}</dl>
        ${interactive ? "" : receipt(booking, award)}
      </div>
      ${showPhotos ? inspection(record, listing) : ""}
      ${interactive ? disputeForm(booking) : bookingActions(booking)}
    </article>`;
  }

  function renderBookings() {
    const coordinator = state.wallet.role === "COORDINATOR";
    const records = state.bookings.filter(({ booking }) => coordinator ||
      sameWallet(booking.owner, state.wallet.account) || sameWallet(booking.borrower, state.wallet.account));
    const queued = coordinator ? records.filter(({ booking }) => Number(booking.status) === DISPUTED) : [];
    const listings = new Map(state.listings.map((record) => [record.item.id, record]));
    $("booking-count").textContent = coordinator ? `${records.length} bookings across all listings` : "Bookings where you are the owner or borrower";
    $("queue-list").innerHTML = queued.map((record) => renderBooking(record, listings, true)).join("")
      || '<div class="empty"><p>No disputes awaiting arbitration.</p></div>';
    $("booking-list").innerHTML = records.map((record) => renderBooking(record, listings, false)).join("")
      || `<div class="empty"><p>${state.wallet.account ? "No bookings yet." : "Connect MetaMask to see your bookings."}</p></div>`;
    for (const form of $("queue-list").querySelectorAll("[data-arbitration]")) {
      updateDisputeForm(form, findBooking(form.dataset.arbitration));
    }
    hydrate($("queue-list"));
    hydrate($("booking-list"));
    tick();
  }

  function findBooking(id) {
    return state.bookings.find(({ booking }) => String(booking.id) === String(id))?.booking;
  }

  function tick() {
    const now = chainNow();
    for (const timer of document.querySelectorAll("[data-deadline]")) {
      const seconds = Number(timer.dataset.deadline) - now;
      const absolute = Math.abs(seconds);
      const days = Math.floor(absolute / 86400);
      const hours = Math.floor(absolute / 3600) % 24;
      const minutes = Math.floor(absolute / 60) % 60;
      const secs = absolute % 60;
      const duration = [days && `${days}d`, (days || hours) && `${hours}h`, `${minutes}m`, `${secs}s`].filter(Boolean).join(" ");
      timer.textContent = seconds > 0 ? `${duration} remaining` : seconds === 0 ? "Deadline reached" : `${duration} overdue`;
    }
    for (const button of document.querySelectorAll("[data-tx]")) {
      let allowed = true;
      if (button.dataset.clock) {
        const [gate, value] = button.dataset.clock.split(":");
        const timestamp = Number(value);
        allowed = gate === "before" ? now < timestamp : gate === "from" ? now >= timestamp : now > timestamp;
      }
      button.disabled = state.busy || !state.ready || !allowed;
    }
  }

  function render() {
    renderWallet();
    renderListings();
    renderBookings();
  }

  const metadata = new Map();
  const pendingMetadata = new Set();
  let metadataRender;
  function documentFor(cid) {
    return metadata.get(cid) || null;
  }

  function loadMetadata(cids) {
    for (const cid of new Set(cids)) {
      if (!ipfs.validCid(cid) || metadata.has(cid) || pendingMetadata.has(cid)) continue;
      pendingMetadata.add(cid);
      ipfs.readDocument(cid).then((data) => {
        pendingMetadata.delete(cid);
        if (!data) return;
        metadata.set(cid, data);
        for (const record of state.listings) record.details = documentFor(record.item.ipfsDetailsCID);
        for (const record of state.bookings) {
          record.returned = documentFor(record.booking.ipfsReturnCID);
          record.evidence = documentFor(record.booking.ipfsEvidenceCID);
        }
        clearTimeout(metadataRender);
        metadataRender = setTimeout(() => { renderListings(); renderBookings(); }, 50);
      });
    }
  }

  let socket;
  let linkMode = "connecting";
  function setConnection(offline = false) {
    const connection = $("connection");
    connection.dataset.state = offline ? "offline" : linkMode;
    connection.querySelector("span").textContent = offline ? "Anvil offline"
      : linkMode === "live" ? "Anvil · Live updates"
      : linkMode === "polling" ? "Anvil · Updates every 1.5 s"
      : "Connecting to Anvil…";
  }

  let refreshPending = false;
  let forceRefresh = false;
  let refreshTask;
  function refresh(force = false) {
    refreshPending = true;
    forceRefresh ||= force;
    refreshTask ??= (async () => {
      while (refreshPending) {
        refreshPending = false;
        const forced = forceRefresh;
        forceRefresh = false;
        try {
          await readSnapshot(forced);
        } catch {
          state.ready = false;
          setConnection(true);
          $("read-error").textContent = "Could not read the escrow contract. Check that Anvil is running and the configured contract is deployed.";
          $("read-error").hidden = false;
          render();
        }
      }
    })().finally(() => { refreshTask = null; });
    return refreshTask;
  }

  async function readSnapshot(force) {
    const wallet = state.wallet;
    const [block, pending] = await Promise.all([
      rpc.getBlock("latest"),
      rpc.getBlock("pending").catch(() => null),
    ]);
    if (!block) throw new Error("Anvil returned no latest block.");
    const wall = wallSeconds();
    const newBlock = block.hash !== state.latestHash;
    if (newBlock) state.chainClockOffset = block.timestamp - wall;
    // Anvil advances the pending timestamp while the latest mined block sits idle.
    state.pendingClockOffset = pending ? pending.timestamp - 1 - wall : null;
    if (!force && !newBlock && state.ready) return;

    const blockTag = block.number;
    const { account } = wallet;
    const [listings, bookings, role, user, balance] = await Promise.all([
      escrow.getAllListings({ blockTag }),
      escrow.getAllBookings({ blockTag }),
      account ? escrow.getRole(account, { blockTag }) : "",
      account ? escrow.getUser(account, { blockTag }) : null,
      account ? escrow.withdrawableBalances(account, { blockTag }) : 0n,
    ]);
    const addresses = new Set(listings.map((item) => item.owner));
    for (const booking of bookings) {
      addresses.add(booking.owner);
      addresses.add(booking.borrower);
    }
    const profiles = await Promise.all(Array.from(addresses, async (address) =>
      [address.toLowerCase(), await escrow.getUser(address, { blockTag })]
    ));
    if (wallet !== state.wallet) return;

    Object.assign(wallet, { role, user, balance });
    state.profiles = new Map(profiles);
    state.listings = listings.map((item) => ({ item, details: documentFor(item.ipfsDetailsCID) }));
    state.bookings = [...bookings].reverse().map((booking) => ({
      booking,
      returned: documentFor(booking.ipfsReturnCID),
      evidence: documentFor(booking.ipfsEvidenceCID),
    }));
    for (const booking of bookings) if (Number(booking.status) !== DISPUTED) drafts.delete(booking.id);
    state.latestHash = block.hash;
    state.ready = true;
    $("read-error").hidden = true;
    setConnection();
    render();
    loadMetadata([
      ...listings.map((item) => item.ipfsDetailsCID),
      ...bookings.flatMap((booking) => [booking.ipfsReturnCID, booking.ipfsEvidenceCID]),
    ]);
  }

  let pollTimer;
  function startPolling() {
    if (linkMode === "polling") return;
    linkMode = "polling";
    setConnection(!state.ready && !$("read-error").hidden);
    const abandoned = socket;
    socket = null;
    if (abandoned) abandoned.destroy().catch(() => {});
    pollTimer ??= setInterval(() => { void refresh(); }, 1500);
    void refresh();
  }

  function startSync() {
    try {
      const provider = new ethers.WebSocketProvider(config.wsUrl, config.chainId);
      socket = provider;
      const ws = provider.websocket;
      const handshake = setTimeout(startPolling, 3000);
      const disconnected = () => {
        clearTimeout(handshake);
        if (socket === provider) startPolling();
      };
      ws.addEventListener("error", disconnected);
      ws.addEventListener("close", disconnected);
      const liveContract = escrow.connect(provider);
      // A wildcard address-scoped subscription covers every escrow event in one stream.
      Promise.all([
        liveContract.on("*", () => { void refresh(); }),
        provider.on("block", () => { void refresh(); }),
        provider.getBlockNumber(),
      ]).then(() => {
        clearTimeout(handshake);
        if (socket !== provider) return;
        linkMode = "live";
        setConnection(!state.ready && !$("read-error").hidden);
        void refresh();
      }).catch(disconnected);
    } catch {
      startPolling();
    }
  }

  let walletRead = 0;
  async function detectWallet() {
    if (!ethereum) return;
    const version = ++walletRead;
    const [accounts, chainId] = await Promise.all([
      ethereum.request({ method: "eth_accounts" }),
      ethereum.request({ method: "eth_chainId" }),
    ]);
    if (version !== walletRead) return;
    const account = accounts[0] || "";
    const chain = Number(chainId);
    if ((account === state.wallet.account || sameWallet(account, state.wallet.account)) && chain === state.wallet.chain) return;
    if (dialog.open && dialog.dataset.action !== "storage") dialog.close();
    drafts.clear();
    state.wallet = { account, chain, role: "", user: null, balance: 0n };
    render();
    await refresh(true);
  }

  function openDialog(title, body, kind) {
    $("dialog-title").textContent = title;
    $("dialog-body").innerHTML = body + '<div class="notice form-status" role="status" aria-live="polite" hidden><strong></strong><span></span></div>';
    dialog.dataset.action = kind;
    dialog.showModal();
  }

  let statusTimer;
  function status(title, detail = "", kind = "info", autoHideMs = 0) {
    clearTimeout(statusTimer);
    $("status-title").textContent = title;
    $("status-detail").textContent = detail;
    $("status").dataset.kind = kind;
    $("status").hidden = false;
    if (autoHideMs > 0) {
      statusTimer = setTimeout(() => { $("status").hidden = true; }, autoHideMs);
    }
    if (dialog.open) {
      const inline = dialog.querySelector(".form-status");
      inline.className = `notice form-status ${kind}`;
      inline.querySelector("strong").textContent = title;
      inline.querySelector("span").textContent = detail;
      inline.hidden = false;
    }
  }

  const errorMessages = {
    CoordinatorRestricted: "The coordinator cannot register, list, or book equipment.",
    OnlyCoordinator: "Only the coordinator can resolve disputes.",
    AlreadyRegistered: "This wallet already has a rental profile.",
    NotRegistered: "Register this wallet before listing or booking equipment.",
    EmptyInput: ([field]) => `Provide a value for ${field}.`,
    InvalidFeeOrDeposit: "Enter a rental fee and deposit greater than zero.",
    ListingNotFound: "This listing no longer exists on the connected chain.",
    ListingNotAvailable: "Someone has already booked this equipment or it is unavailable.",
    CannotBookOwnListing: "Choose equipment listed by another wallet.",
    InvalidDeadlines: "Choose a future pickup deadline and a later return deadline.",
    ExactPaymentRequired: ([expected, sent]) => `The booking requires ${money(expected)}. The transaction sent ${money(sent)}.`,
    BookingNotFound: "This booking no longer exists on the connected chain.",
    UnauthorizedActor: "The connected wallet cannot take this action.",
    InvalidBookingState: ([current, expected]) => `The booking is ${statusNames[Number(current)]}. This action requires ${statusNames[Number(expected)]}.`,
    PickupDeadlinePassed: "The pickup deadline has passed.",
    PickupDeadlineNotReached: "Wait until the pickup deadline before expiring the booking.",
    ReturnDeadlineNotPassed: "The owner can open a non-return dispute after the return deadline.",
    InvalidDepositAward: "Choose an award within the original security deposit.",
    NonReturnRequiresFullDeposit: "A non-return dispute awards the entire deposit to the owner.",
    NothingToWithdraw: "There are no funds to claim.",
    EthTransferFailed: "The wallet could not receive the ETH transfer.",
  };

  function nestedError(error, predicate) {
    const queue = [error];
    const visited = new Set();
    while (queue.length) {
      const item = queue.shift();
      if (!item || visited.has(item)) continue;
      if (predicate(item)) return item;
      if (typeof item === "object") {
        visited.add(item);
        queue.push(item.error, item.info?.error, item.cause, item.data, item.originalError);
      }
    }
    return null;
  }

  function showFailure(error) {
    const rejected = nestedError(error, (item) => item.code === "ACTION_REJECTED" || item.code === 4001);
    if (rejected) {
      status("Request rejected", "You declined the request in MetaMask.", "warning");
      return;
    }
    const data = nestedError(error, (item) => typeof item === "string" && /^0x[0-9a-f]{8,}$/i.test(item));
    let decoded;
    try { if (data) decoded = escrow.interface.parseError(data); } catch {}
    if (decoded) {
      const message = errorMessages[decoded.name];
      status(`Contract reverted · ${decoded.name}`, typeof message === "function" ? message(decoded.args) : message || "The contract rejected this action.", "error");
    } else if (error.code === "CALL_EXCEPTION") {
      status("Contract reverted", error.reason || error.shortMessage || "The contract rejected this action.", "error");
    } else {
      status("Could not complete the action", error.shortMessage || error.message || "Try again.", "error");
    }
  }

  function updateBusyControls() {
    $("claim-button").disabled = !state.ready || !onTargetChain() || state.wallet.balance === 0n || state.busy;
    $("new-listing").disabled = state.busy;
    for (const input of $("register-form").elements) input.disabled = state.busy;
    for (const button of dialog.querySelectorAll('[type="submit"]')) button.disabled = state.busy;
    for (const form of $("queue-list").querySelectorAll("[data-arbitration]")) {
      updateDisputeForm(form, findBooking(form.dataset.arbitration));
    }
    tick();
  }

  async function transact(method, prepare) {
    if (state.busy || !state.ready || !state.wallet.account || !onTargetChain()) return;
    const wallet = state.wallet;
    const startingDialog = dialog.open ? dialog.dataset.action : null;
    state.busy = true;
    updateBusyControls();
    try {
      const args = await prepare();
      const [accounts, chain] = await Promise.all([
        ethereum.request({ method: "eth_accounts" }),
        ethereum.request({ method: "eth_chainId" }),
      ]);
      if (wallet !== state.wallet || !sameWallet(accounts[0], wallet.account) || Number(chain) !== config.chainId) {
        throw new Error("The active wallet or network changed. Reopen the action with the current wallet.");
      }
      const provider = new ethers.BrowserProvider(ethereum);
      const signer = await provider.getSigner(wallet.account);
      status("Awaiting MetaMask signature", "Review the transaction in MetaMask.");
      const transaction = await escrow.connect(signer)[method](...args);
      status("Transaction pending", transaction.hash);
      let result;
      try {
        result = await transaction.wait();
      } catch (error) {
        if (error.code === "TRANSACTION_REPLACED" && !error.cancelled) {
          result = error.receipt;
        } else {
          if (error.code === "CALL_EXCEPTION" && !error.data && error.receipt) {
            await rpc.call({
              to: transaction.to,
              from: transaction.from,
              data: transaction.data,
              value: transaction.value,
              blockTag: error.receipt.blockNumber,
            });
          }
          throw error;
        }
      }
      status("Transaction confirmed", result.hash, "info", 5000);
      if (startingDialog && dialog.open && dialog.dataset.action === startingDialog) dialog.close();
      if (method === "registerUser") $("register-form").reset();
      await refresh(true);
    } catch (error) {
      showFailure(error);
      if (error.code === "CALL_EXCEPTION") await refresh(true);
    } finally {
      state.busy = false;
      updateBusyControls();
    }
  }

  const photoUpload = '<label>Photo<input name="image" type="file" accept="image/*" required></label>';
  function listingDialog() {
    openDialog("List equipment", `<form id="listing-form">
      <div class="fields"><label>Title<input name="title" required></label><label>Category<input name="category" required></label></div>
      <label>Description<textarea name="description" required></textarea></label>
      <label>Condition notes<textarea name="conditionNotes" required></textarea></label>
      <div class="fields">
        <label>Rental fee (ETH)<input name="rentalFee" type="number" inputmode="decimal" min="0.000000000000000001" step="any" required></label>
        <label>Security deposit (ETH)<input name="deposit" type="number" inputmode="decimal" min="0.000000000000000001" step="any" required></label>
      </div>
      ${photoUpload}<button class="button primary" type="submit">Publish listing</button>
    </form>`, "listing");
  }

  function dateInput(timestamp) {
    const date = new Date(timestamp * 1000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
  }

  function setBookingDeadlines(form, pickup, returned) {
    const now = chainNow();
    form.elements.pickup.value = dateInput(now + pickup);
    form.elements.returned.value = dateInput(now + returned);
  }

  function bookingDialog(id) {
    const record = state.listings.find(({ item }) => String(item.id) === id);
    if (!record || record.item.status !== 0n || sameWallet(record.item.owner, state.wallet.account)) return;
    const { item, details } = record;
    openDialog("Book equipment", `<form id="book-form" data-id="${item.id}">
      <p class="booking-item">${escape(metadataText(details?.title) || `Equipment #${item.id}`)}</p>
      <div class="presets">
        <button class="button secondary" type="button" data-action="demo">+2m / +10m Demo</button>
        <button class="button secondary" type="button" data-action="standard">+1h / +24h Standard</button>
      </div>
      <div class="fields">
        <label>Pickup deadline<input name="pickup" type="datetime-local" step="1" required></label>
        <label>Return deadline<input name="returned" type="datetime-local" step="1" required></label>
      </div>
      <p class="help">Deadlines use your local time. Pickup must be in the future and return must follow pickup.</p>
      <dl class="prices">
        <div><dt>Rental fee</dt><dd>${money(item.rentalFee)}</dd></div>
        <div><dt>Security deposit</dt><dd>${money(item.deposit)}</dd></div>
      </dl>
      <p class="notice escrow-total">Total to lock <strong class="amount">${money(item.rentalFee + item.deposit)}</strong></p>
      <button class="button primary" type="submit">Book and fund escrow</button>
    </form>`, "book");
    setBookingDeadlines($("book-form"), 120, 600);
  }

  function proofDialog(method, id) {
    const title = method === "reportReturn" ? "Report return" : method === "nonReturnDispute" ? "Open non-return dispute" : "Open dispute";
    openDialog(title, `<form id="proof-form" data-method="${method === "reportReturn" ? "reportReturn" : "openDispute"}" data-id="${id}">
      <p>Booking #${id}. The photo and note are stored off-chain.</p>
      ${photoUpload}<label>Note<textarea name="note" required></textarea></label>
      <button class="button primary" type="submit">${title}</button>
    </form>`, "proof");
  }

  function storageDialog() {
    const settings = ipfs.getSettings();
    openDialog("Storage settings", `<form id="storage-form">
      <label>Storage mode<select name="mode">
        <option value="pinata">Pinata</option><option value="local">Local development</option>
      </select></label>
      <label>Pinata JWT<input name="jwt" type="password" autocomplete="off" spellcheck="false"></label>
      <p class="help">Pinata publishes files to IPFS. The JWT stays in this browser tab. Local development stores files on this server and works without a JWT.</p>
      <button class="button primary" type="submit">Save settings</button>
    </form>`, "storage");
    const form = $("storage-form");
    form.elements.mode.value = settings.mode;
    form.elements.jwt.value = settings.jwt;
    form.elements.jwt.required = settings.mode === "pinata";
  }

  async function switchChain() {
    const chainId = ethers.toQuantity(config.chainId);
    try {
      try {
        await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
      } catch (error) {
        if (!nestedError(error, (item) => item.code === 4902)) throw error;
        await ethereum.request({
          method: "wallet_addEthereumChain",
          params: [{ chainId, chainName: "Local Anvil", rpcUrls: [config.rpcUrl], nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } }],
        });
        if (Number(await ethereum.request({ method: "eth_chainId" })) !== config.chainId) {
          await ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
        }
      }
      await detectWallet();
    } catch (error) {
      showFailure(error);
    }
  }

  function trimmed(data, name) {
    const value = data.get(name).trim();
    if (!value) throw new Error("Fill in all required fields.");
    return value;
  }

  function positiveEth(raw) {
    let value;
    try { value = ethers.parseEther(raw); } catch {}
    if (!value || value <= 0n || value > ethers.MaxUint256) {
      throw new Error("Enter a positive ETH amount with up to 18 decimal places.");
    }
    return value;
  }

  async function uploadWithMetadata(file, details) {
    const settings = ipfs.getSettings();
    status("Uploading photo to IPFS", "The wallet prompt appears after storage finishes.");
    const imageCID = await ipfs.uploadFile(file, settings);
    status("Uploading metadata to IPFS");
    return ipfs.uploadJson({ ...details, imageCID }, settings);
  }

  document.addEventListener("submit", (event) => {
    const form = event.target;
    const arbitrationId = form.dataset.arbitration;
    event.preventDefault();
    if (form.id === "storage-form") {
      ipfs.saveSettings(form.elements.mode.value, form.elements.jwt.value);
      dialog.close();
      renderWallet();
      status("Storage settings saved", "", "info", 4000);
      return;
    }
    if (state.busy) return;
    const data = new FormData(form);
    if (form.id === "register-form" && canWrite("UNREGISTERED")) {
      void transact("registerUser", async () => {
        const name = trimmed(data, "name");
        status("Uploading profile photo to IPFS");
        return [name, await ipfs.uploadFile(data.get("image"))];
      });
    }
    if (form.id === "listing-form" && canWrite("REGISTERED")) {
      void transact("createListing", async () => {
        const rentalFee = positiveEth(data.get("rentalFee"));
        const deposit = positiveEth(data.get("deposit"));
        if (rentalFee + deposit > ethers.MaxUint256) throw new Error("The total exceeds the maximum on-chain amount.");
        const details = Object.fromEntries(["title", "category", "description", "conditionNotes"].map((key) => [key, trimmed(data, key)]));
        return [rentalFee, deposit, await uploadWithMetadata(data.get("image"), details)];
      });
    }
    if (form.id === "book-form" && canWrite("REGISTERED")) {
      void transact("bookEquipment", async () => {
        const item = state.listings.find(({ item }) => String(item.id) === form.dataset.id)?.item;
        if (!item || item.status !== 0n) throw new Error("This listing is no longer available.");
        const pickup = Math.floor(new Date(data.get("pickup")).getTime() / 1000);
        const returned = Math.floor(new Date(data.get("returned")).getTime() / 1000);
        if (!Number.isSafeInteger(pickup) || !Number.isSafeInteger(returned) || pickup <= chainNow() || returned <= pickup) {
          throw new Error("Choose a future pickup deadline and a later return deadline.");
        }
        return [item.id, pickup, returned, { value: item.rentalFee + item.deposit }];
      });
    }
    if (form.id === "proof-form" && canWrite("REGISTERED")) {
      void transact(form.dataset.method, async () => {
        const note = trimmed(data, "note");
        const cid = await uploadWithMetadata(data.get("image"), { note, uploadedAt: new Date().toISOString() });
        return [form.dataset.id, cid];
      });
    }
    if (arbitrationId && canWrite("COORDINATOR")) {
      const booking = findBooking(arbitrationId);
      if (!booking || Number(booking.status) !== DISPUTED) return;
      const award = booking.returnReported ? readAward(data.get("award"), booking.deposit) : booking.deposit;
      if (award !== null) void transact("resolveDispute", () => [booking.id, award]);
    }
  });

  $("queue-list").addEventListener("input", (event) => {
    const form = event.target.closest("[data-arbitration]");
    const booking = form && findBooking(form.dataset.arbitration);
    if (!booking?.returnReported) return;
    const { split, award } = form.elements;
    if (event.target === split) {
      const max = sliderSteps(booking.deposit);
      award.value = eth((booking.deposit * BigInt(split.value) + max / 2n) / max);
    }
    drafts.set(booking.id, award.value);
    updateDisputeForm(form, booking);
  });

  dialog.addEventListener("change", (event) => {
    if (event.target.name === "mode") {
      event.target.form.elements.jwt.required = event.target.value === "pinata";
    }
  });

  const directMethods = ["confirmPickup", "cancelBooking", "expireBooking", "approveReturn"];
  document.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    const { action: selected, id, filter } = button.dataset;
    if (filter) {
      state.filter = filter;
      renderListings();
    }
    if (selected === "switch") void switchChain();
    if (selected === "book") bookingDialog(id);
    if (["reportReturn", "openDispute", "nonReturnDispute"].includes(selected)) proofDialog(selected, id);
    if (directMethods.includes(selected)) void transact(selected, () => [id]);
    if (selected === "demo") setBookingDeadlines($("book-form"), 120, 600);
    if (selected === "standard") setBookingDeadlines($("book-form"), 3600, 86400);
  });

  $("sort").addEventListener("change", (event) => {
    state.sort = event.target.value;
    renderListings();
  });
  $("wallet-button").addEventListener("click", async () => {
    try {
      await ethereum.request({ method: "eth_requestAccounts" });
      await detectWallet();
    } catch (error) {
      showFailure(error);
    }
  });
  $("claim-button").addEventListener("click", () => { void transact("claimFunds", () => []); });
  $("new-listing").addEventListener("click", listingDialog);
  $("storage-button").addEventListener("click", storageDialog);
  $("dialog-close").addEventListener("click", () => dialog.close());
  $("status-close").addEventListener("click", () => { $("status").hidden = true; });

  const walletChanged = () => { void detectWallet().catch(showFailure); };
  ethereum?.on("accountsChanged", walletChanged);
  ethereum?.on("chainChanged", walletChanged);
  window.addEventListener("storage", (event) => {
    if ((event.key === "escrowStorageMode" || event.key === null) && dialog.open && dialog.dataset.action === "storage") {
      const form = $("storage-form");
      form.elements.mode.value = ipfs.getSettings().mode;
      form.elements.jwt.required = form.elements.mode.value === "pinata";
    }
  });
  setInterval(tick, 1000);
  void refresh();
  walletChanged();
  startSync();
})();
