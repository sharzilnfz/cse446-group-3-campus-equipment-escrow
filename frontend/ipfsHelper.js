(() => {
  const modeKey = "escrowStorageMode";
  const jwtKey = "pinataJwt";
  const pinataApi = "https://api.pinata.cloud/pinning";
  const rawGateway = window.ESCROW_CONFIG?.pinataGateway || "https://gateway.pinata.cloud/ipfs/";
  const gateway = rawGateway.endsWith("/") ? rawGateway : `${rawGateway}/`;
  const allowedImageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"]);
  const validCid = (cid) => typeof cid === "string" && /^[a-zA-Z0-9]+$/.test(cid);
  const readMode = () => localStorage.getItem(modeKey) || (readJwt() ? "pinata" : "local");
  const readJwt = () => sessionStorage.getItem(jwtKey) || "";

  function saveSettings(mode, jwt) {
    localStorage.setItem(modeKey, mode);
    if (jwt.trim()) sessionStorage.setItem(jwtKey, jwt.trim());
    else sessionStorage.removeItem(jwtKey);
  }

  async function pin(kind, input, settings) {
    let response;
    if (settings.mode === "local") {
      const headers = kind === "file"
        ? { "X-File-Type": input.type || "application/octet-stream" }
        : { "Content-Type": "application/json" };
      response = await fetch(`/api/local-ipfs/pin-${kind}`, {
        method: "POST",
        headers,
        body: kind === "file" ? input : JSON.stringify(input),
      });
    } else {
      if (!settings.jwt) throw new Error("Enter a Pinata JWT or select Local development in Storage settings.");
      const headers = { Authorization: `Bearer ${settings.jwt}` };
      let body;
      if (kind === "file") {
        body = new FormData();
        body.append("file", input);
      } else {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify({ pinataContent: input });
      }
      const endpoint = kind === "file" ? "pinFileToIPFS" : "pinJSONToIPFS";
      response = await fetch(`${pinataApi}/${endpoint}`, { method: "POST", headers, body });
    }
    if (!response.ok) {
      const service = settings.mode === "local" ? "Local storage" : "Pinata";
      throw new Error(`${service} rejected the upload (HTTP ${response.status}).`);
    }
    const { IpfsHash: cid } = await response.json();
    if (!validCid(cid)) throw new Error("Storage did not return a valid CID.");
    return cid;
  }

  async function uploadFile(file, settings = getSettings()) {
    if (!file?.size || !allowedImageTypes.has(file.type)) {
      throw new Error("Choose a PNG, JPEG, WebP, GIF, or AVIF image.");
    }
    if (settings.mode === "local" && file.size > 10 * 1024 * 1024) {
      throw new Error("Local storage supports images up to 10 MB.");
    }
    return pin("file", file, settings);
  }

  function getSettings() {
    return { mode: readMode(), jwt: readJwt() };
  }

  const responses = new Map();
  const documents = new Map();

  async function getLocal(cid) {
    try {
      const response = await fetch(`/local-ipfs/${cid}`, { signal: AbortSignal.timeout(5000) });
      if (response.ok) return response;
      await response.body?.cancel();
    } catch {
      // The production gateway can still serve public CIDs if local storage is offline.
    }
    return null;
  }

  function resolveLocal(cid) {
    if (!responses.has(cid)) {
      responses.set(cid, getLocal(cid).then(async (response) => {
        if (!response) {
          responses.delete(cid);
          return false;
        }
        await response.body?.cancel();
        return true;
      }));
    }
    return responses.get(cid);
  }

  async function assetUrl(cid) {
    if (!validCid(cid)) return "";
    if (await resolveLocal(cid)) return `/local-ipfs/${cid}`;
    return gateway + cid;
  }

  function readDocument(cid) {
    if (!validCid(cid)) return Promise.resolve(null);
    if (!documents.has(cid)) {
      documents.set(cid, (async () => {
        try {
          const url = await assetUrl(cid);
          const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
          if (!response.ok) {
            await response.body?.cancel();
            return null;
          }
          const type = response.headers.get("Content-Type") || "";
          if (type.startsWith("image/")) {
            await response.body?.cancel();
            return { imageCID: cid };
          }
          const data = await response.json();
          return data && typeof data === "object" && !Array.isArray(data) ? data : null;
        } catch {
          return null;
        }
      })().then((data) => {
        if (!data) documents.delete(cid);
        return data;
      }));
    }
    return documents.get(cid);
  }

  window.EscrowIPFS = {
    gateway,
    getSettings,
    saveSettings,
    assetUrl,
    readDocument,
    validCid,
    uploadFile,
    uploadJson: (value, settings = getSettings()) => pin("json", value, settings),
  };
})();
