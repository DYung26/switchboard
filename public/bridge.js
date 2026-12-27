      const BASE_URL_KEY = "apiscribe:bridge-base-url";
      const TOKEN_KEY = "apiscribe:bridge-token";
      const INSTANCE_ID_KEY = "apiscribe:browser-instance-id";
      const PROFILE_LABEL_KEY = "apiscribe:profile-label";
      const baseUrlInput = document.querySelector("#base-url");
      const tokenInput = document.querySelector("#token");
      const profileLabelInput = document.querySelector("#profile-label");
      const instanceIdDisplay = document.querySelector("#instance-id");
      const status = document.querySelector("#status");
      const connectButton = document.querySelector("#connect");
      const disconnectButton = document.querySelector("#disconnect");
      const HEARTBEAT_INTERVAL_MS = 20_000;
      const TAILSCALE_IPV4_FIRST_OCTET = 100;
      const TAILSCALE_IPV4_SECOND_OCTET_MIN = 64;
      const TAILSCALE_IPV4_SECOND_OCTET_MAX = 127;
      let running = false;
      let pollController;
      let activeConnection;
      let disconnectRequested = false;

      const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

      function isTailscaleHostname(hostname) {
        if (hostname.endsWith(".ts.net")) return true;
        const octets = hostname.split(".").map(Number);
        return octets.length === 4
          && octets.every((octet) => Number.isInteger(octet) && octet >= 0 && octet <= 255)
          && octets[0] === TAILSCALE_IPV4_FIRST_OCTET
          && octets[1] >= TAILSCALE_IPV4_SECOND_OCTET_MIN
          && octets[1] <= TAILSCALE_IPV4_SECOND_OCTET_MAX;
      }

      function normalizeBaseUrl(value) {
        const url = new URL(value);
        const localHost = ["localhost", "127.0.0.1"].includes(url.hostname);
        const tailnetHost = isTailscaleHostname(url.hostname);
        const allowedHttp = url.protocol === "http:" && (localHost || tailnetHost);
        if (url.protocol !== "https:" && !allowedHttp) {
          throw new Error("Use HTTPS for remote servers, or HTTP for localhost and private Tailscale addresses.");
        }
        return url.origin;
      }

      async function sendToSwitchboard(type, payload) {
        const result = await chrome.runtime.sendMessage({ type, payload });
        if (result?.error) throw new Error(result.error);
        return result;
      }

      async function getBrowserInstanceId() {
        const stored = await chrome.storage.local.get(INSTANCE_ID_KEY);
        const browserInstanceId = stored[INSTANCE_ID_KEY] || crypto.randomUUID();
        if (!stored[INSTANCE_ID_KEY]) {
          await chrome.storage.local.set({ [INSTANCE_ID_KEY]: browserInstanceId });
        }
        instanceIdDisplay.textContent = "Browser instance ID: " + browserInstanceId;
        return browserInstanceId;
      }

      function getBrowserMetadata(browserInstanceId, profileLabel) {
        const brands = navigator.userAgentData?.brands ?? [];
        const browserBrand = brands.find(({ brand }) => !["Chromium", "Not.A/Brand"].includes(brand));
        const browserName = browserBrand?.brand
          ?? (navigator.userAgent.includes("Edg/") ? "Microsoft Edge" : "Chromium");
        const browserVersion = browserBrand?.version
          ?? (navigator.userAgent.match(/(?:Edg|Chrome)\/([\d.]+)/)?.[1] || "");

        return {
          browser_instance_id: browserInstanceId,
          extension_id: chrome.runtime.id,
          browser_name: browserName,
          browser_version: browserVersion,
          extension_version: chrome.runtime.getManifest().version,
          profile_label: profileLabel,
        };
      }

      async function registerBrowserInstance(baseUrl, token, metadata) {
        const response = await fetch(baseUrl + "/v1/bridge/instances/register", {
          method: "POST",
          headers: {
            authorization: "Bearer " + token,
            "content-type": "application/json",
          },
          body: JSON.stringify(metadata),
          cache: "no-store",
        });
        if (!response.ok) throw new Error("Browser registration failed: HTTP " + response.status);
      }

      async function sendHeartbeat(connection) {
        const response = await fetch(
          connection.baseUrl + "/v1/bridge/instances/" + connection.browserInstanceId + "/heartbeat",
          {
            method: "POST",
            headers: { authorization: "Bearer " + connection.token },
            cache: "no-store",
          },
        );
        if (response.status === 404) {
          await registerBrowserInstance(connection.baseUrl, connection.token, connection.metadata);
          return;
        }
        if (!response.ok) throw new Error("Browser heartbeat failed: HTTP " + response.status);
      }

      async function unregisterBrowserInstance(connection) {
        const response = await fetch(
          connection.baseUrl + "/v1/bridge/instances/" + connection.browserInstanceId,
          {
            method: "DELETE",
            headers: { authorization: "Bearer " + connection.token },
            cache: "no-store",
          },
        );
        if (!response.ok && response.status !== 404) {
          throw new Error("Browser disconnect failed: HTTP " + response.status);
        }
      }

      async function waitForTabLoad(tabId) {
        const tab = await chrome.tabs.get(tabId);
        if (tab.status === "complete") return;
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            chrome.tabs.onUpdated.removeListener(listener);
            reject(new Error("Provider tab did not finish loading."));
          }, 20000);
          const listener = (updatedTabId, changeInfo) => {
            if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
            clearTimeout(timeout);
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          };
          chrome.tabs.onUpdated.addListener(listener);
          void chrome.tabs.get(tabId).then((currentTab) => {
            if (currentTab.status !== "complete") return;
            clearTimeout(timeout);
            chrome.tabs.onUpdated.removeListener(listener);
            resolve();
          }).catch((error) => {
            clearTimeout(timeout);
            chrome.tabs.onUpdated.removeListener(listener);
            reject(error);
          });
        });
      }

      async function getOrCreateProviderTab(origin) {
        const bridgeTab = await chrome.tabs.getCurrent();
        const tabs = await chrome.tabs.query({ url: origin + "/*", currentWindow: true });
        let tab = tabs.find((candidate) => candidate.active) || tabs[0];

        if (!tab) {
          tab = await chrome.tabs.create({
            ...(bridgeTab?.windowId !== undefined ? { windowId: bridgeTab.windowId } : {}),
            url: origin + "/",
            active: false,
          });
        }

        if (tab.id === undefined) throw new Error("Could not identify the provider browser tab.");
        await waitForTabLoad(tab.id);
        return tab.id;
      }

      async function executeBridgeJob(job) {
        if (job.operation === "switchboard.accounts.list") {
          const provider = await sendToSwitchboard("switchboard/provider/get", { provider: job.payload.provider });
          const accounts = await sendToSwitchboard("switchboard/account/list", { origin: provider.origin });
          return {
            result: accounts.map(({ id, name, origin, createdAt, lastUsed }) => ({
              id,
              name,
              origin,
              createdAt,
              ...(lastUsed !== undefined ? { lastUsed } : {}),
            })),
          };
        }

        if (job.operation !== "provider.chat.completions.create" && job.operation !== "provider.conversations.get") {
          throw new Error("Unsupported APIScribe bridge operation: " + job.operation);
        }

        const provider = await sendToSwitchboard("switchboard/provider/get", { provider: job.payload.provider });
        const tabId = await getOrCreateProviderTab(provider.origin);
        if (job.payload.accountId) {
          await sendToSwitchboard("switchboard/account/switch-for-tab", {
            accountId: job.payload.accountId,
            origin: provider.origin,
            tabId,
          });
        }
        const type = job.operation === "provider.chat.completions.create"
          ? "switchboard/provider/chat-completion/create"
          : "switchboard/provider/conversation/get";
        return { result: await sendToSwitchboard(type, { ...job.payload, tabId }) };
      }

      async function runBridge(baseUrl, token) {
        if (running) return;
        running = true;
        disconnectRequested = false;
        connectButton.disabled = true;
        disconnectButton.disabled = false;

        try {
          const browserInstanceId = await getBrowserInstanceId();
          const profileLabel = profileLabelInput.value.trim().slice(0, 80);
          await chrome.storage.local.set({ [PROFILE_LABEL_KEY]: profileLabel });
          const metadata = getBrowserMetadata(browserInstanceId, profileLabel);
          await registerBrowserInstance(baseUrl, token, metadata);

          activeConnection = { baseUrl, token, browserInstanceId, metadata };
          status.textContent = "Connected as " + (profileLabel || metadata.browserName) + ". Waiting for APIScribe jobs.";
          const heartbeatTimer = setInterval(() => {
            void sendHeartbeat(activeConnection).catch((error) => {
              status.textContent = error instanceof Error ? error.message : String(error);
            });
          }, HEARTBEAT_INTERVAL_MS);

          while (running) {
            try {
              const controller = new AbortController();
              pollController = controller;
              const response = await fetch(
                baseUrl + "/v1/bridge/jobs/next?browser_instance_id=" + encodeURIComponent(browserInstanceId),
                {
                  headers: { authorization: "Bearer " + token },
                  cache: "no-store",
                  signal: controller.signal,
                },
              );
              if (pollController === controller) pollController = undefined;
              if (!running) break;
              if (response.status === 204) continue;
              if (!response.ok) throw new Error("Job polling failed: HTTP " + response.status);

              const { job } = await response.json();
              let completion;
              try {
                completion = await executeBridgeJob(job);
              } catch (error) {
                completion = { error: error instanceof Error ? error.message : String(error) };
              }

              const completed = await fetch(
                baseUrl + "/v1/bridge/jobs/" + job.id + "/complete?browser_instance_id=" + encodeURIComponent(browserInstanceId),
                {
                  method: "POST",
                  headers: {
                    authorization: "Bearer " + token,
                    "content-type": "application/json",
                  },
                  body: JSON.stringify(completion),
                },
              );
              if (!completed.ok) throw new Error("Job completion failed: HTTP " + completed.status);
              status.textContent = "Completed " + job.operation + ". Waiting for the next job.";
            } catch (error) {
              if (!running) break;
              status.textContent = error instanceof Error ? error.message : String(error);
              try {
                await registerBrowserInstance(baseUrl, token, metadata);
              } catch (registrationError) {
                status.textContent = registrationError instanceof Error ? registrationError.message : String(registrationError);
              }
              await wait(1500);
            }
          }

          clearInterval(heartbeatTimer);
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : String(error);
        } finally {
          pollController = undefined;
          if (activeConnection) {
            try {
              await unregisterBrowserInstance(activeConnection);
            } catch (error) {
              status.textContent = error instanceof Error ? error.message : String(error);
            }
            activeConnection = undefined;
          }
          running = false;
          connectButton.disabled = false;
          disconnectButton.disabled = true;
          if (disconnectRequested) status.textContent = "Disconnected.";
        }
      }

      async function initialize() {
        const stored = await chrome.storage.local.get([BASE_URL_KEY, TOKEN_KEY, PROFILE_LABEL_KEY]);
        baseUrlInput.value = stored[BASE_URL_KEY] ?? "";
        tokenInput.value = stored[TOKEN_KEY] ?? "";
        profileLabelInput.value = stored[PROFILE_LABEL_KEY] ?? "";
        await getBrowserInstanceId();
      }

      connectButton.addEventListener("click", () => {
        try {
          const baseUrl = normalizeBaseUrl(baseUrlInput.value.trim());
          const token = tokenInput.value.trim();
          if (token.length < 32) throw new Error("Bridge token must contain at least 32 characters.");
          void chrome.storage.local.set({ [BASE_URL_KEY]: baseUrl, [TOKEN_KEY]: token })
            .then(() => runBridge(baseUrl, token))
            .catch((error) => { status.textContent = error instanceof Error ? error.message : String(error); });
        } catch (error) {
          status.textContent = error instanceof Error ? error.message : String(error);
        }
      });

      disconnectButton.addEventListener("click", () => {
        disconnectRequested = true;
        running = false;
        status.textContent = "Disconnecting.";
        pollController?.abort();
      });

      void initialize().catch((error) => {
        status.textContent = error instanceof Error ? error.message : String(error);
      });
