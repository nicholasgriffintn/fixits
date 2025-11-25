(() => {
  const config = window.FIXIT_CONFIG || {};
  const FIXIT_REFRESH_MS = 5 * 60 * 1000;
  const state = {
    entries: [],
    fixits: [],
    selectedFixitId: null,
    socket: null,
    pollHandle: null,
    reconnectHandle: null,
  };

  const tbody = document.querySelector("#leaderboard-table tbody");
  const statusEl = document.querySelector("#status");
  const fixitSelect = document.querySelector("#fixit-select");

  if (!config.httpApiBaseUrl) {
    statusEl.textContent = "Missing httpApiBaseUrl in config.js";
    return;
  }

  fixitSelect.addEventListener("change", () => {
    setSelectedFixit(fixitSelect.value);
  });

  init();

  async function init() {
    await refreshFixits();
    setInterval(refreshFixits, FIXIT_REFRESH_MS);
  }

  async function refreshFixits() {
    try {
      const res = await fetch(`${config.httpApiBaseUrl}/leaderboard`);
      const data = await res.json();
      state.fixits = data.fixits || [];
      populateFixitSelect(state.fixits);
      const availableIds = new Set(state.fixits.map((fixit) => fixit.id));
      let next = state.selectedFixitId;
      if (!next || !availableIds.has(next)) {
        if (data.latestFixitId && availableIds.has(data.latestFixitId)) {
          next = data.latestFixitId;
        } else {
          next = state.fixits[0]?.id;
        }
      }
      if (next) {
        setSelectedFixit(next);
      } else {
        statusEl.textContent = "No fixit data yet.";
      }
    } catch (error) {
      console.error("Failed to load fixit list", error);
      statusEl.textContent = "Unable to load fixit list.";
    }
  }

  function populateFixitSelect(fixits) {
    fixitSelect.innerHTML = "";
    if (fixits.length === 0) {
      const option = document.createElement("option");
      option.textContent = "No data yet";
      option.value = "";
      fixitSelect.appendChild(option);
      fixitSelect.disabled = true;
      return;
    }

    fixitSelect.disabled = false;
    for (const fixit of fixits) {
      const option = document.createElement("option");
      option.value = fixit.id;
      option.textContent = fixit.label || fixit.id;
      fixitSelect.appendChild(option);
    }
  }

  async function fetchLeaderboard() {
    if (!state.selectedFixitId) {
      return;
    }

    try {
      const res = await fetch(
        `${config.httpApiBaseUrl}/leaderboard/${state.selectedFixitId}`
      );
      const data = await res.json();
      state.entries = data.entries || [];
      render();
      statusEl.textContent = `Viewing ${state.selectedFixitId} — refreshed ${new Date().toLocaleTimeString()}`;
    } catch (error) {
      console.error("Failed to fetch leaderboard", error);
      statusEl.textContent = "Error fetching leaderboard.";
    }
  }

  function render() {
    tbody.innerHTML = "";
    state.entries
      .slice()
      .sort((a, b) => Number(b.points || 0) - Number(a.points || 0))
      .forEach((entry, index) => {
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td>${index + 1}</td>
          <td>${entry.user}</td>
          <td>${entry.points ?? 0}</td>
          <td>${entry.bugsClosed ?? 0}</td>
          <td>${formatDate(entry.lastEventTimestamp)}</td>
        `;
        tbody.appendChild(tr);
      });
  }

  function formatDate(value) {
    if (!value) return "-";
    try {
      return new Date(value).toLocaleString();
    } catch {
      return value;
    }
  }

  function setSelectedFixit(fixitId, options = {}) {
    if (!fixitId || fixitId === state.selectedFixitId) {
      return;
    }
    state.selectedFixitId = fixitId;
    state.entries = [];
    render();

    if (options.updateSelect !== false) {
      fixitSelect.value = fixitId;
    }

    if (state.pollHandle) {
      clearInterval(state.pollHandle);
    }
    fetchLeaderboard();
    state.pollHandle = setInterval(fetchLeaderboard, 30000);
    restartRealtime();
  }

  function restartRealtime() {
    stopRealtimeSubscription();
    startRealtimeSubscription();
  }

  function stopRealtimeSubscription() {
    if (state.socket) {
      state.socket.onclose = null;
      state.socket.close();
      state.socket = null;
    }
    if (state.reconnectHandle) {
      clearTimeout(state.reconnectHandle);
      state.reconnectHandle = null;
    }
  }

  function startRealtimeSubscription() {
    if (!config.appsyncUrl || !config.appsyncApiKey || !state.selectedFixitId) {
      return;
    }

    const url = new URL(config.appsyncUrl);
    const realTimeUrl = url
      .toString()
      .replace("https://", "wss://")
      .replace("appsync-api", "appsync-realtime-api");

    const authHeaders = {
      host: url.host,
      "x-api-key": config.appsyncApiKey,
    };

    const ws = new WebSocket(
      `${realTimeUrl}?header=${btoa(
        JSON.stringify(authHeaders)
      )}&payload=${btoa("{}")}`,
      "graphql-ws"
    );
    state.socket = ws;

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "connection_init" }));
    };

    ws.onmessage = (event) => {
      const data = JSON.parse(event.data);
      if (data.type === "connection_ack") {
        const query = `
          subscription LeaderboardUpdated($fixitId: ID!) {
            leaderboardUpdated(fixitId: $fixitId) {
              fixitId
              user
              points
              bugsClosed
              lastEventTimestamp
            }
          }
        `;
        ws.send(
          JSON.stringify({
            id: "1",
            type: "start",
            payload: {
              data: JSON.stringify({
                query,
                variables: { fixitId: state.selectedFixitId },
              }),
              extensions: {
                authorization: authHeaders,
              },
            },
          })
        );
        statusEl.textContent = `Realtime connection — ${state.selectedFixitId}`;
      } else if (data.type === "data" && data.payload?.data) {
        const entry = data.payload.data.leaderboardUpdated;
        if (entry.fixitId === state.selectedFixitId) {
          mergeEntry(entry);
        }
      } else if (data.type === "error") {
        console.error("Realtime error", data);
      }
    };

    ws.onclose = () => {
      state.reconnectHandle = setTimeout(() => {
        startRealtimeSubscription();
      }, 5000);
    };
  }

  function mergeEntry(entry) {
    const index = state.entries.findIndex((e) => e.user === entry.user);
    if (index === -1) {
      state.entries.push(entry);
    } else {
      state.entries[index] = entry;
    }
    render();
  }
})();
