"use strict";

/* ------------------------------------------------------------------
 * Globals that /counting-script.js (calculateScore) expects to exist.
 * ------------------------------------------------------------------ */
var grid_buttons = [];
var counting_squares = [];
var high_score_display = null;
var logged_in = false; // multiplayer has no accounts (yet)
var game_for_zero = false;
var remaining_numbers = 25;
var bomber_tagger = {1:"B", 2:"o", 3:"m", 4:"b", 5:"e", 6:"r", 7:"_", 8:"T", 9:"A", 10:"G", 11:"g", 12:"E", 13:"R"};
var bomber_tagger_enabled = false;

function toBomberTagger(number) {
    return bomber_tagger[number];
}

function fromBomberTagger(letter) {
    return parseInt(Object.keys(bomber_tagger).find(key => bomber_tagger[key] == letter));
}

(function () {
    const $ = (id) => document.getElementById(id);

    const ERRORS = {
        room_not_found: "Hra s tímto kódem neexistuje.",
        already_started: "Tato hra už začala.",
        room_full: "Hra je plná.",
        invalid_code: "Kód hry není platný.",
        connect_failed: "Nepodařilo se připojit. Zkus to prosím znovu.",
    };

    // ---------- connection / lobby state ----------
    let ws = null;
    let pingTimer = null;
    let joined = false;
    let leaving = false;
    let state = null;
    let roomCode = null;
    let shownError = false;

    // ---------- game state ----------
    let numbersQueue = [];
    let currentNumber = 0;
    let canPlace = false;
    let gameRunning = false;
    let timeProgressWidth = 0;
    let loopTimer = null;
    let countdownTimer = null;
    let beginTimeout = null;
    let acabProgress = 0;
    const acabPattern = [1, 3, 1, 2];

    let numberDisplay, remainingDisplay, timeProgress;

    // ======================= start-up =======================

    let initialized = false;
    document.addEventListener("DOMContentLoaded", init);
    if (document.readyState !== "loading") init();

    function init() {
        if (initialized) return;
        initialized = true;

        buildBoard();
        numberDisplay = $("number-display");
        remainingDisplay = $("remaining-display");
        timeProgress = $("time-progress");
        high_score_display = $("high-score-display");

        const params = new URLSearchParams(location.search);
        const codeFromLink = (params.get("code") || "").toUpperCase();
        if (codeFromLink) {
            $("code-in").value = codeFromLink.slice(0, 6);
            $("nick-in").focus();
        }

        $("create-btn").addEventListener("click", createGame);
        $("join-btn").addEventListener("click", joinGame);
        $("code-in").addEventListener("keydown", (e) => { if (e.key === "Enter") joinGame(); });
        $("nick-in").addEventListener("keydown", (e) => {
            if (e.key === "Enter") ($("code-in").value.trim() ? joinGame() : createGame());
        });
        $("copy-btn").addEventListener("click", copyLink);
        $("start-btn").addEventListener("click", () => send({ type: "start" }));
        $("leave-btn").addEventListener("click", leave);
        $("leave-btn-2").addEventListener("click", leave);
        $("rematch-btn").addEventListener("click", () => send({ type: "rematch" }));
        $("banner-btn").addEventListener("click", () => { location.href = "/multiplayer/"; });
        for (const el of document.querySelectorAll(".host-only")) {
            el.addEventListener("change", sendSettings);
        }
    }

    // ======================= join / create =======================

    function readNick() {
        const nick = $("nick-in").value.replace(/\s+/g, " ").trim();
        if (!nick) {
            setJoinError("Nejdřív zadej přezdívku.");
            $("nick-in").focus();
            return null;
        }
        return nick;
    }

    function setJoinError(text) {
        $("join-error").textContent = text;
    }

    function setBusy(busy) {
        $("create-btn").disabled = busy;
        $("join-btn").disabled = busy;
    }

    async function createGame() {
        setJoinError("");
        const nick = readNick();
        if (!nick) return;
        setBusy(true);
        try {
            const res = await fetch("/api/rooms", { method: "POST" });
            if (!res.ok) throw new Error("create failed");
            const { code } = await res.json();
            connect(code, nick);
        } catch {
            setJoinError(ERRORS.connect_failed);
            setBusy(false);
        }
    }

    async function joinGame() {
        setJoinError("");
        const nick = readNick();
        if (!nick) return;
        const code = $("code-in").value.trim().toUpperCase();
        if (!code) {
            setJoinError("Zadej kód hry.");
            $("code-in").focus();
            return;
        }
        setBusy(true);
        try {
            const res = await fetch("/api/rooms/" + encodeURIComponent(code));
            if (res.status === 404 || res.status === 400) {
                setJoinError(ERRORS.room_not_found);
                setBusy(false);
                return;
            }
            if (!res.ok) throw new Error("lookup failed");
            const info = await res.json();
            if (info.phase !== "lobby") {
                setJoinError(ERRORS.already_started);
                setBusy(false);
                return;
            }
            connect(code, nick);
        } catch {
            setJoinError(ERRORS.connect_failed);
            setBusy(false);
        }
    }

    function connect(code, nick) {
        roomCode = code;
        joined = false;
        shownError = false;
        const proto = location.protocol === "https:" ? "wss" : "ws";
        ws = new WebSocket(`${proto}://${location.host}/api/rooms/${code}/ws?nick=${encodeURIComponent(nick)}`);
        ws.addEventListener("message", onMessage);
        ws.addEventListener("close", onClose);
        ws.addEventListener("error", () => {});
        pingTimer = setInterval(() => {
            if (ws && ws.readyState === WebSocket.OPEN) ws.send("ping");
        }, 25000);
    }

    function onClose() {
        clearInterval(pingTimer);
        if (leaving) return;
        stopTimers();
        if (!joined) {
            if (!shownError) setJoinError(ERRORS.connect_failed);
            setBusy(false);
            showScreen("join");
        } else {
            showBanner("Spojení se hrou bylo přerušeno.");
        }
    }

    function leave() {
        leaving = true;
        stopTimers();
        if (ws) ws.close(1000);
        location.href = "/multiplayer/";
    }

    function send(message) {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    }

    // ======================= messages from the server =======================

    function onMessage(event) {
        if (event.data === "pong") return;
        let msg;
        try {
            msg = JSON.parse(event.data);
        } catch {
            return;
        }
        switch (msg.type) {
            case "state":
                joined = true;
                state = msg;
                onState(msg);
                break;
            case "start":
                startRound(msg);
                break;
            case "error":
                // The server refused us (room full, already started, ...).
                shownError = true;
                setJoinError(ERRORS[msg.code] || ERRORS.connect_failed);
                setBusy(false);
                showScreen("join");
                if (ws) ws.close(1000);
                break;
        }
    }

    function onState(s) {
        const isHost = s.you === s.hostId;
        if (s.phase === "lobby") {
            resetGameUI();
            showScreen("lobby");
            renderLobby(s, isHost);
        } else if (s.phase === "playing") {
            renderWaitStatus(s);
        } else if (s.phase === "finished") {
            if (gameRunning || canPlace) stopGame();
            showScreen("game");
            renderResults(s, isHost);
        }
    }

    // ======================= lobby =======================

    function renderLobby(s, isHost) {
        $("code-display").textContent = roomCode;
        renderQr();

        const speedRadio = document.querySelector(`input[name="speed"][value="${s.settings.speed}"]`);
        if (speedRadio) speedRadio.checked = true;
        $("game-for-zero").checked = s.settings.mode === "game_for_zero";
        for (const el of document.querySelectorAll(".host-only")) el.disabled = !isHost;

        $("start-btn").hidden = !isHost;
        $("lobby-note").textContent = isHost
            ? "Pošli kód nebo odkaz kamarádům a až budete všichni, zmáčkni Start."
            : "Čekáme, až hostitel spustí hru.";

        const list = $("players-list");
        list.textContent = "";
        for (const p of s.players) {
            const li = document.createElement("li");
            li.textContent = p.nick;
            const tags = [];
            if (p.id === s.hostId) tags.push("hostitel");
            if (p.id === s.you) tags.push("ty");
            if (tags.length) {
                const tag = document.createElement("span");
                tag.className = "tag";
                tag.textContent = " (" + tags.join(", ") + ")";
                li.appendChild(tag);
            }
            list.appendChild(li);
        }
    }

    function sendSettings() {
        const checked = document.querySelector('input[name="speed"]:checked');
        send({
            type: "settings",
            speed: checked ? Number(checked.value) : 5,
            mode: $("game-for-zero").checked ? "game_for_zero" : "classic",
        });
    }

    function shareLink() {
        return `${location.origin}/multiplayer/?code=${roomCode}`;
    }

    // Draws the share link as a QR code (SVG, so it stays sharp at any size).
    let qrDrawnFor = null;
    function renderQr() {
        if (qrDrawnFor === roomCode) return;
        const box = $("qr-code");
        try {
            const qr = qrcode(0, "M");
            qr.addData(shareLink());
            qr.make();
            const n = qr.getModuleCount();
            const quiet = 4; // white border required by QR scanners
            let path = "";
            for (let r = 0; r < n; r++) {
                for (let c = 0; c < n; c++) {
                    if (qr.isDark(r, c)) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
                }
            }
            const size = n + quiet * 2;
            const ns = "http://www.w3.org/2000/svg";
            const svg = document.createElementNS(ns, "svg");
            svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
            svg.setAttribute("role", "img");
            svg.setAttribute("aria-label", "QR kód pro připojení do hry");
            svg.setAttribute("shape-rendering", "crispEdges");
            const bg = document.createElementNS(ns, "rect");
            bg.setAttribute("width", size);
            bg.setAttribute("height", size);
            bg.setAttribute("fill", "#fff");
            const dark = document.createElementNS(ns, "path");
            dark.setAttribute("d", path);
            dark.setAttribute("fill", "#000");
            svg.append(bg, dark);
            box.textContent = "";
            box.appendChild(svg);
            qrDrawnFor = roomCode;
        } catch {
            $("qr-box").hidden = true; // the link and code still work without it
        }
    }

    async function copyLink() {
        const link = shareLink();
        try {
            await navigator.clipboard.writeText(link);
            $("copy-status").textContent = "Zkopírováno!";
        } catch {
            window.prompt("Zkopíruj odkaz:", link);
        }
        setTimeout(() => { $("copy-status").textContent = ""; }, 2500);
    }

    // ======================= game =======================

    function buildBoard() {
        const table = $("board");
        for (let r = 0; r < 5; r++) {
            const tr = table.insertRow();
            tr.insertCell();
            for (let c = 0; c < 5; c++) {
                const btn = document.createElement("button");
                btn.className = "button";
                btn.addEventListener("click", cellClick);
                tr.insertCell().appendChild(btn);
            }
            tr.insertCell().className = "counting-square";
        }
        const last = table.insertRow();
        for (let c = 0; c < 7; c++) last.insertCell().className = "counting-square";

        grid_buttons = document.getElementsByClassName("button");
        counting_squares = document.getElementsByClassName("counting-square");
        for (let i = 0; i < grid_buttons.length; i++) grid_buttons[i].id = i;
        for (let i = 0; i < counting_squares.length; i++) counting_squares[i].id = "c" + i;
    }

    function resetGameUI() {
        stopTimers();
        gameRunning = false;
        canPlace = false;
        for (const el of grid_buttons) el.textContent = "";
        for (const el of counting_squares) el.textContent = "";
        numberDisplay.textContent = "0";
        remainingDisplay.textContent = "Zbývá čísel: 25";
        timeProgressWidth = 0;
        timeProgress.style.width = "0px";
        $("results").hidden = true;
        $("wait-status").textContent = "";
    }

    function startRound(msg) {
        resetGameUI();
        showScreen("game");
        numbersQueue = msg.numbers.map(String);
        game_for_zero = msg.mode === "game_for_zero";
        unplaced_number_punishment = 0;
        remaining_numbers = numbersQueue.length;
        remainingDisplay.textContent = "Zbývá čísel: " + remaining_numbers;

        let count = 3;
        numberDisplay.textContent = count;
        countdownTimer = setInterval(() => {
            count--;
            if (count > 0) {
                numberDisplay.textContent = count;
                return;
            }
            clearInterval(countdownTimer);
            countdownTimer = null;
            numberDisplay.textContent = "GO!";
            beginTimeout = setTimeout(() => {
                beginTimeout = null;
                gameRunning = true;
                nextNumber();
                loopTimer = setInterval(gameLoop, msg.speed * 10);
            }, 1000);
        }, 1000);
    }

    function gameLoop() {
        if (timeProgressWidth >= 200) {
            timeProgressWidth = 0;
            timeProgress.style.width = "0px";
            if (canPlace && game_for_zero) unplaced_number_punishment += 2;
            nextNumber();
        } else {
            timeProgressWidth += 2;
            timeProgress.style.width = timeProgressWidth + "px";
        }
    }

    function nextNumber() {
        if (remaining_numbers > 0) {
            currentNumber = numbersQueue.shift();
            numberDisplay.textContent = bomber_tagger_enabled ? toBomberTagger(currentNumber) : currentNumber;
            remaining_numbers--;
            remainingDisplay.textContent = "Zbývá čísel: " + remaining_numbers;
            canPlace = true;
        } else {
            finishGame();
        }
    }

    function finishGame() {
        clearInterval(loopTimer);
        loopTimer = null;
        canPlace = false;
        gameRunning = false;
        timeProgressWidth = 0;
        timeProgress.style.width = "0px";
        const score = calculateScore();
        numberDisplay.textContent = score;
        $("wait-status").textContent = "Čekáme na ostatní hráče…";
        send({ type: "result", score });
    }

    // Used when the server ends the game while we are still playing.
    function stopGame() {
        stopTimers();
        gameRunning = false;
        canPlace = false;
    }

    function stopTimers() {
        clearInterval(loopTimer);
        clearInterval(countdownTimer);
        clearTimeout(beginTimeout);
        loopTimer = countdownTimer = beginTimeout = null;
    }

    function cellClick(event) {
        const cell = event.currentTarget;

        // Hidden "Bomber tagger" switch: 1, 3, 1, 2 before the game starts.
        if (Number(cell.id) === acabPattern[acabProgress] && !gameRunning) {
            acabProgress++;
        } else {
            acabProgress = 0;
        }
        if (acabProgress === acabPattern.length) {
            bomber_tagger_enabled = !bomber_tagger_enabled;
            window.alert(bomber_tagger_enabled ? "Bomber tagger enabled!" : "Bomber tagger disabled!");
            acabProgress = 0;
        }

        if (cell.textContent === "" && canPlace) {
            cell.textContent = bomber_tagger_enabled ? toBomberTagger(currentNumber) : currentNumber;
            canPlace = false;
        }
    }

    // ======================= results =======================

    function renderWaitStatus(s) {
        // Only shown once this player has finished and is waiting for the others.
        if (!$("wait-status").textContent) return;
        const active = s.players.filter((p) => !p.left);
        const done = active.filter((p) => p.done).length;
        $("wait-status").textContent = `Čekáme na ostatní hráče… (hotovo ${done} z ${active.length})`;
    }

    function renderResults(s, isHost) {
        const zero = s.settings.mode === "game_for_zero";
        const rows = s.players.slice().sort((a, b) => {
            if (a.score === null && b.score === null) return 0;
            if (a.score === null) return 1;
            if (b.score === null) return -1;
            return zero ? a.score - b.score : b.score - a.score;
        });

        const table = $("results-table");
        while (table.rows.length > 1) table.deleteRow(1);

        let rank = 0;
        let previousScore = null;
        rows.forEach((p, i) => {
            if (p.score !== null && p.score !== previousScore) rank = i + 1;
            previousScore = p.score;
            const tr = table.insertRow();
            if (p.id === s.you) tr.className = "me";
            const rankCell = tr.insertCell();
            rankCell.className = "combination";
            rankCell.textContent = p.score === null ? "–" : rank + ".";
            const nickCell = tr.insertCell();
            nickCell.className = "combination";
            nickCell.textContent = p.nick + (p.left ? " (odešel)" : "");
            tr.insertCell().textContent = p.score === null ? "–" : p.score;
        });

        $("results-mode").textContent = zero
            ? "Hra na nulu – vyhrává nejnižší skóre."
            : "Vyhrává nejvyšší skóre.";
        $("rematch-btn").hidden = !isHost;
        $("results-note").textContent = isHost ? "" : "Čekáme, až hostitel spustí další hru.";
        $("wait-status").textContent = "";
        $("results").hidden = false;
        $("results").scrollIntoView({ behavior: "smooth" });
    }

    // ======================= small helpers =======================

    function showScreen(name) {
        for (const id of ["join", "lobby", "game"]) {
            $("screen-" + id).hidden = id !== name;
        }
        $("banner").hidden = true;
    }

    function showBanner(text) {
        $("banner-text").textContent = text;
        $("banner").hidden = false;
    }
})();
