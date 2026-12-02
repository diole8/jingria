// ==========================================
// МОДУЛЬ МГНОВЕННОЙ СИНХРОНИЗАЦИИ С MYSQL БАЗОЙ ДАННЫХ u3747302_default
// ==========================================
(function () {
    const API_ENDPOINT = 'api.php';
    const CLOUD_SESSION_KEY = 'domofon_cloud_session_v2';
    const SYNC_POLL_INTERVAL_MS = 2500; // Опрос сервера каждые 2.5 секунды

    // Встроенная локальная тестовая учётная запись (работает автономно без БД)
    const LOCAL_TEST_ACCOUNT = {
        login: 'test',
        password: 'test',
        role: 'admin'
    };

    let activeSession = null;
    let syncIntervalId = null;
    let knownTicketStates = new Map();
    let isInitialCloudLoad = true;
    let isOnlineReady = false;
    let lastTicketsHash = '';
    let lastTrashHash = '';

    function isLocalTestSession(session = activeSession) {
        return Boolean(session && session.isLocalTest);
    }

    function authenticateLocally(login, password) {
        const cleanLogin = String(login || '').trim();
        if (!cleanLogin || !password) {
            return { ok: false, error: 'Укажите логин и пароль' };
        }

        if (
            cleanLogin.toLowerCase() === LOCAL_TEST_ACCOUNT.login.toLowerCase() &&
            password === LOCAL_TEST_ACCOUNT.password
        ) {
            return { ok: true, role: LOCAL_TEST_ACCOUNT.role, isLocalTest: true };
        }

        const adminLogin = (accessSettings.adminLogin || 'Dimon').trim();
        const adminPass = accessSettings.adminPassword || '';
        if (cleanLogin.toLowerCase() === adminLogin.toLowerCase()) {
            if (!adminPass || password === adminPass) {
                if (!adminPass) {
                    accessSettings.adminPassword = password;
                    saveOrgSettingsToStorage();
                }
                return { ok: true, role: 'admin', isLocalTest: true };
            }
            return { ok: false, error: 'Неверный пароль администратора' };
        }

        const foundUser = (accessSettings.users || []).find(
            u => u.login && u.login.toLowerCase() === cleanLogin.toLowerCase()
        );
        if (foundUser && foundUser.password === password) {
            return { ok: true, role: foundUser.role || 'dispatcher', isLocalTest: true };
        }

        return { ok: false, error: 'Неверный логин или пароль (для локального теста: test / test)' };
    }

    function setOnlineBadge(state, text) {
        const dot = document.getElementById('onlinePingDot');
        const label = document.getElementById('onlinePingText');
        if (!dot || !label) return;

        if (state === 'online') {
            dot.className = 'w-2 h-2 rounded-full bg-emerald-400 animate-pulse';
            label.className = 'font-semibold text-emerald-300';
        } else if (state === 'local') {
            dot.className = 'w-2 h-2 rounded-full bg-sky-400';
            label.className = 'font-semibold text-sky-300';
        } else if (state === 'connecting') {
            dot.className = 'w-2 h-2 rounded-full bg-sky-400 animate-ping';
            label.className = 'font-semibold text-sky-300';
        } else {
            dot.className = 'w-2 h-2 rounded-full bg-amber-400';
            label.className = 'font-semibold text-amber-300';
        }
        label.textContent = text;
    }

    async function apiCall(action, payload = null, queryParams = {}) {
        const url = new URL(API_ENDPOINT, window.location.href);
        url.searchParams.set('action', action);
        Object.entries(queryParams).forEach(([k, v]) => url.searchParams.set(k, v));

        const options = payload
            ? {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }
            : { method: 'GET' };

        const res = await fetch(url.toString(), options);
        const rawText = await res.text();

        let data = null;
        try {
            data = JSON.parse(rawText);
        } catch (parseErr) {
            const err = new Error(`Некорректный ответ сервера (HTTP ${res.status})`);
            err.isServerError = true;
            throw err;
        }

        if (!res.ok) {
            const err = new Error(data?.error || `Ошибка сервера HTTP ${res.status}`);
            err.isServerError = true;
            err.serverPayload = data;
            throw err;
        }

        return data;
    }

    function applyCloudQuotaToHeader(quota) {
        if (!quota) return;
        const usedBytes = Number(quota.used_bytes || 0);
        const headerBadge = document.getElementById('headerCloudQuotaText');
        if (headerBadge) {
            headerBadge.textContent = `${(usedBytes / (1024 ** 3)).toFixed(2)}/10 ГБ`;
        }
    }

    async function initCloudEngine() {
        let saved = null;
        try {
            const savedRaw = localStorage.getItem(CLOUD_SESSION_KEY);
            saved = savedRaw ? JSON.parse(savedRaw) : null;
        } catch (e) {
            saved = null;
        }

        // Если была сохранена автономная тестовая сессия — сразу восстанавливаем её
        if (saved && saved.isLocalTest && saved.login && saved.password && saved.workspace) {
            const localCheck = authenticateLocally(saved.login, saved.password);
            if (localCheck.ok) {
                setOnlineBadge('local', 'Тест-режим (локально)');
                await startCloudListeners(saved.login, saved.password, localCheck.role, saved.workspace, true, true);
                return;
            }
        }

        try {
            setOnlineBadge('connecting', 'Подключение к БД...');
            const ping = await apiCall('sync_state', null, { workspace: saved?.workspace || 'INGRIA-MAIN' });
            isOnlineReady = Boolean(ping && ping.ok);
            if (ping?.cloudQuota) applyCloudQuotaToHeader(ping.cloudQuota);
            setOnlineBadge(isOnlineReady ? 'online' : 'offline', isOnlineReady ? 'БД Online' : 'Offline');

            if (saved && saved.login && saved.password && saved.workspace) {
                const authRes = await apiCall('auth', {
                    login: saved.login,
                    password: saved.password,
                    workspace: saved.workspace
                });
                if (authRes.ok) {
                    if (authRes.access) {
                        accessSettings = { ...accessSettings, ...authRes.access };
                        saveOrgSettingsToStorage();
                        if (typeof applyUserPermissionsToUI === 'function') applyUserPermissionsToUI();
                    }
                    await startCloudListeners(String(saved.login).trim(), saved.password, authRes.role, saved.workspace, true, false);
                } else {
                    localStorage.removeItem(CLOUD_SESSION_KEY);
                }
            }
        } catch (err) {
            console.error('Ошибка подключения к api.php:', err);
            setOnlineBadge('offline', 'Локально (нет БД)');
            if (saved && saved.login && saved.password && saved.workspace) {
                const fallback = authenticateLocally(saved.login, saved.password);
                if (fallback.ok) {
                    await startCloudListeners(saved.login, saved.password, fallback.role, saved.workspace, true, true);
                }
            }
        }
    }

    window.addEventListener('online', () => {
        if (activeSession && !isLocalTestSession()) pullStateFromServer(false);
    });
    window.addEventListener('offline', () => {
        if (!isLocalTestSession()) {
            setOnlineBadge('offline', 'Нет сети');
            showToast('Нет подключения к интернету. Изменения сохраняются локально.', 'error');
        }
    });

    function sanitizeWorkspaceKey(raw) {
        return String(raw || 'INGRIA-MAIN')
            .trim()
            .toUpperCase()
            .replace(/[^A-Z0-9_-]/g, '')
            .slice(0, 32) || 'INGRIA-MAIN';
    }

    window.pushAccessConfigToCloud = async function () {
        if (!activeSession || isLocalTestSession()) return;
        try {
            await apiCall('save_config', {
                workspace: activeSession.workspace,
                key: 'access',
                data: {
                    adminLogin: accessSettings.adminLogin || 'Dimon',
                    adminPassword: accessSettings.adminPassword || '',
                    users: accessSettings.users || [],
                    restrictSettingsToAdmin: accessSettings.restrictSettingsToAdmin !== false
                }
            });
            await apiCall('save_config', {
                workspace: activeSession.workspace,
                key: 'org',
                data: {
                    orgName: orgSettings.orgName,
                    sector: orgSettings.sector,
                    cities: orgSettings.cities,
                    masters: orgSettings.masters,
                    categories: orgSettings.categories,
                    presets: orgSettings.presets
                }
            });
        } catch (err) {
            console.error('Ошибка сохранения настроек в БД:', err);
        }
    };

    async function pullStateFromServer(showNotify = false) {
        if (!activeSession || isLocalTestSession()) return;
        try {
            const res = await apiCall('sync_state', null, {
                workspace: activeSession.workspace,
                login: activeSession.login,
                role: activeSession.role
            });
            if (!res.ok) return;

            isOnlineReady = true;
            if (res.cloudQuota) applyCloudQuotaToHeader(res.cloudQuota);

            // 1. Список сотрудников онлайн
            const uniqueMembers = Array.from(new Set((res.members || []).map(m => m.login).filter(Boolean)));
            const listEl = document.getElementById('cloudMembersList');
            if (listEl) {
                listEl.innerHTML = uniqueMembers.length
                    ? `<span class="text-slate-500">В сети сейчас:</span> <strong class="text-slate-800">${uniqueMembers.map(escapeHtml).join(', ')}</strong>`
                    : '';
            }

            // 2. Права доступа и справочники
            if (res.configs && res.configs.access) {
                const newAccessStr = JSON.stringify(res.configs.access);
                if (newAccessStr !== JSON.stringify(accessSettings)) {
                    accessSettings = {
                        ...accessSettings,
                        ...res.configs.access,
                        users: Array.isArray(res.configs.access.users) ? res.configs.access.users.map(u => ({
                            ...u,
                            allCities: u.allCities === true || u.role === 'admin',
                            allowedCities: Array.isArray(u.allowedCities) ? u.allowedCities : []
                        })) : []
                    };
                    saveOrgSettingsToStorage();
                    syncCitiesDropdowns();
                    if (typeof applyUserPermissionsToUI === 'function') applyUserPermissionsToUI();
                    renderTable();
                }
            }

            if (res.configs && res.configs.org) {
                const orgCfg = res.configs.org;
                if (orgCfg.orgName) orgSettings.orgName = orgCfg.orgName;
                if (orgCfg.sector) orgSettings.sector = orgCfg.sector;
                if (Array.isArray(orgCfg.cities) && orgCfg.cities.length) orgSettings.cities = orgCfg.cities;
                if (Array.isArray(orgCfg.masters)) orgSettings.masters = orgCfg.masters;
                if (Array.isArray(orgCfg.categories) && orgCfg.categories.length) orgSettings.categories = orgCfg.categories;
                if (Array.isArray(orgCfg.presets)) orgSettings.presets = orgCfg.presets;
            }

            // 3. Синхронизация заявок
            const serverTickets = (res.tickets || []).map(t => normalizeTicketAddressFields(t));

            if (isInitialCloudLoad && serverTickets.length === 0 && tickets.length > 0) {
                await apiCall('bulk_tickets', { workspace: activeSession.workspace, tickets });
                isInitialCloudLoad = false;
                return;
            }

            let hasNewIncoming = false;
            let hasEmergencyIncoming = false;
            let latestIncomingTicket = null;

            serverTickets.forEach(item => {
                if (!isInitialCloudLoad && !knownTicketStates.has(item.id) && item.updatedBy !== activeSession.login) {
                    if (isCityAllowedForCurrentUser(item.city)) {
                        hasNewIncoming = true;
                        latestIncomingTicket = item;
                        if (item.urgency === 'Аварийная') hasEmergencyIncoming = true;
                    }
                }
                knownTicketStates.set(item.id, `${item.status}_${item.updatedAt || ''}`);
            });

            const currentTicketsHash = JSON.stringify(serverTickets);
            if (currentTicketsHash !== lastTicketsHash) {
                lastTicketsHash = currentTicketsHash;
                tickets = serverTickets;
                syncStreetsFromExistingTickets(true);
                saveTicketsToStorage();
                syncCitiesDropdowns();
                syncDictionariesUI();
                updateMastersFilterOptions();
                renderOrgHeader();
                updateStats();
                renderTable();
            }

            // 4. Синхронизация корзины
            const serverTrash = (res.trash || []).map(t => normalizeTicketAddressFields(t));
            const currentTrashHash = JSON.stringify(serverTrash);
            if (currentTrashHash !== lastTrashHash) {
                lastTrashHash = currentTrashHash;
                trashedTickets = serverTrash;
                purgeExpiredTrash(true);
                saveTrashToStorage();
                updateTrashBadges();
                if (!document.getElementById('trashModal')?.classList.contains('hidden')) {
                    renderTrashList();
                }
            }

            const syncEl = document.getElementById('cloudLastSyncInfo');
            if (syncEl) syncEl.textContent = `Последняя синхронизация с БД: ${new Date().toLocaleTimeString('ru-RU')}`;
            setOnlineBadge('online', 'БД Online • Синхр.');

            if (hasNewIncoming) {
                playNotificationSound(hasEmergencyIncoming ? 'emergency' : 'new');
                showToast('Получена новая заявка от коллеги!', 'info');

                if (window.ingriaDesktop?.isDesktop) {
                    const addrText = latestIncomingTicket?.address || '';
                    const numText = latestIncomingTicket?.number ? `№${latestIncomingTicket.number}` : '';
                    window.ingriaDesktop.notifyNewTicket({
                        title: hasEmergencyIncoming
                            ? `АВАРИЙНАЯ заявка ${numText}`.trim()
                            : `Новая заявка ${numText}`.trim(),
                        body: addrText || 'Поступила новая заявка от коллеги',
                        autoShow: true
                    });
                }
            }
            if (showNotify) {
                showToast(`Синхронизировано заявок из базы: ${serverTickets.length}`, 'success');
            }

            isInitialCloudLoad = false;
        } catch (err) {
            console.error('Ошибка фоновой синхронизации:', err);
            setOnlineBadge('offline', 'Сбой связи с БД');
        }
    }

    window.forceCloudSyncNow = async function () {
        if (!activeSession) {
            showToast('Сначала выполните вход в базу', 'error');
            return;
        }
        if (isLocalTestSession()) {
            updateStats();
            renderTable();
            showToast('Локальный тестовый режим: данные актуальны в localStorage', 'info');
            return;
        }
        setOnlineBadge('connecting', 'Обновление...');
        await pullStateFromServer(true);
    };

    window.openCloudAccessModal = function () {
        const modal = document.getElementById('cloudModal');
        const connectedBox = document.getElementById('cloudConnectedBox');
        const loginForm = document.getElementById('cloudLoginForm');

        if (activeSession) {
            connectedBox.classList.remove('hidden');
            loginForm.classList.add('hidden');
            document.getElementById('cloudActiveLogin').textContent = activeSession.login;
            document.getElementById('cloudActiveWorkspace').textContent = activeSession.workspace;
            const roleNames = { admin: 'Администратор', dispatcher: 'Менеджер / Диспетчер', master: 'Мастер' };
            document.getElementById('cloudActiveRoleBadge').textContent = isLocalTestSession()
                ? `${roleNames[activeSession.role] || 'Сотрудник'} • Тест`
                : (roleNames[activeSession.role] || 'Сотрудник');
            document.getElementById('cloudManageUsersBtn').classList.toggle('hidden', activeSession.role !== 'admin');

            const syncInfoEl = document.getElementById('cloudLastSyncInfo');
            if (syncInfoEl && isLocalTestSession()) {
                syncInfoEl.textContent = 'Режим: локальная сессия (данные хранятся только в браузере)';
            }

            const allowedSummaryEl = document.getElementById('cloudAllowedCitiesSummary');
            if (allowedSummaryEl) {
                if (!isCityRestrictedForCurrentUser()) {
                    allowedSummaryEl.innerHTML = `<span class="text-slate-500">Доступ к городам:</span> <strong class="text-emerald-700">Все города (полный доступ)</strong>`;
                } else {
                    const permitted = getPermittedCitiesForCurrentUser();
                    allowedSummaryEl.innerHTML = permitted.length
                        ? `<span class="text-slate-500">Разрешённые города:</span> <strong class="text-blue-700">${permitted.map(escapeHtml).join(', ')}</strong>`
                        : `<span class="text-rose-600 font-semibold">Вам пока не назначены города. Обратитесь к администратору.</span>`;
                }
            }
        } else {
            connectedBox.classList.add('hidden');
            loginForm.classList.remove('hidden');
            let saved = {};
            try {
                saved = JSON.parse(localStorage.getItem(CLOUD_SESSION_KEY) || '{}');
            } catch (e) {}
            document.getElementById('cloudLoginInput').value = saved.login || accessSettings.adminLogin || 'Dimon';
            document.getElementById('cloudPasswordInput').value = '';
            document.getElementById('cloudWorkspaceInput').value = saved.workspace || 'INGRIA-MAIN';
        }
        modal.classList.remove('hidden');
    };

    window.closeCloudAccessModal = function () {
        document.getElementById('cloudModal')?.classList.add('hidden');
    };

    window.generateWorkspaceCode = function () {
        const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
        document.getElementById('cloudWorkspaceInput').value = `ING-${rand}`;
    };

    window.copyWorkspaceCode = function () {
        if (!activeSession) return;
        navigator.clipboard?.writeText(activeSession.workspace);
        showToast(`Код журнала «${activeSession.workspace}» скопирован`, 'success');
    };

    window.connectCloudSession = async function (event) {
        event.preventDefault();
        const login = document.getElementById('cloudLoginInput').value.trim();
        const password = document.getElementById('cloudPasswordInput').value;
        const workspace = sanitizeWorkspaceKey(document.getElementById('cloudWorkspaceInput').value);

        if (!login || !password || !workspace) {
            showToast('Укажите логин, пароль и код журнала', 'error');
            return;
        }

        // 1. Вход под встроенным тестовым аккаунтом (test / test)
        if (
            login.toLowerCase() === LOCAL_TEST_ACCOUNT.login.toLowerCase() &&
            password === LOCAL_TEST_ACCOUNT.password
        ) {
            await startCloudListeners(LOCAL_TEST_ACCOUNT.login, password, LOCAL_TEST_ACCOUNT.role, workspace, false, true);
            closeCloudAccessModal();
            return;
        }

        const btn = document.getElementById('cloudSubmitBtn');
        const gateBtn = document.getElementById('gateSubmitBtn');
        if (btn) btn.disabled = true;
        if (gateBtn) gateBtn.disabled = true;

        try {
            const check = await apiCall('auth', { login, password, workspace });
            if (!check.ok) {
                showToast(check.error || 'Неверный логин или пароль', 'error');
                return;
            }
            if (check.access) {
                accessSettings = { ...accessSettings, ...check.access };
                saveOrgSettingsToStorage();
            }
            await startCloudListeners(login, password, check.role, workspace, false, false);
            if (check.isNewWorkspace && check.role === 'admin') {
                await window.pushAccessConfigToCloud();
            }
            closeCloudAccessModal();
        } catch (err) {
            console.error('Ошибка входа через api.php:', err);
            // 2. Фолбэк на локальный вход, если БД или api.php недоступны
            const localCheck = authenticateLocally(login, password);
            if (localCheck.ok) {
                showToast(`${err.message}. Выполнен автономный вход в локальном режиме`, 'info');
                await startCloudListeners(login, password, localCheck.role, workspace, false, true);
                closeCloudAccessModal();
            } else {
                showToast(err.message || 'Нет связи с БД. Для автономного входа используйте test / test', 'error');
            }
        } finally {
            if (btn) btn.disabled = false;
            if (gateBtn) gateBtn.disabled = false;
        }
    };

    async function startCloudListeners(login, password, role, workspace, isSilent, isLocalTest = false) {
        stopCloudListeners();

        activeSession = { login, password, role, workspace, isLocalTest };
        currentAuthRole = role;
        currentAuthLogin = login;
        localStorage.setItem(CLOUD_SESSION_KEY, JSON.stringify(activeSession));
        isInitialCloudLoad = true;
        knownTicketStates.clear();
        lastTicketsHash = '';
        lastTrashHash = '';

        updateAuthGateVisibility();
        if (typeof applyUserPermissionsToUI === 'function') applyUserPermissionsToUI();

        orgSettings.dispatcher = login;
        saveOrgSettingsToStorage();
        syncCitiesDropdowns();
        renderOrgHeader();
        updateStats();
        renderTable();
        updateCloudUIState();

        if (isLocalTest) {
            if (!isSilent) {
                showToast(`Автономный вход: ${login} (изменения сохраняются локально в браузере)`, 'success');
            }
            return;
        }

        await pullStateFromServer(false);

        syncIntervalId = setInterval(() => {
            if (document.visibilityState === 'visible') {
                pullStateFromServer(false);
            }
        }, SYNC_POLL_INTERVAL_MS);

        if (!isSilent) {
            const roleLabel = role === 'admin' ? 'Администратор (все города)' : (role === 'master' ? 'Мастер' : 'Менеджер');
            showToast(`Подключено к БД: ${login} (${roleLabel})`, 'success');
        }
    }

    function stopCloudListeners() {
        if (syncIntervalId) {
            clearInterval(syncIntervalId);
            syncIntervalId = null;
        }
    }

    function updateCloudUIState() {
        const dot = document.getElementById('cloudStatusDot');
        const icon = document.getElementById('cloudAuthIcon');
        const label = document.getElementById('cloudBtnLabel');
        const logoutBtn = document.getElementById('headerLogoutBtn');
        const footerMode = document.getElementById('storageModeFooter');

        if (activeSession) {
            const isTest = isLocalTestSession();
            if (dot) dot.className = isTest ? 'w-2 h-2 rounded-full bg-sky-400' : 'w-2 h-2 rounded-full bg-emerald-400';
            if (icon) icon.className = isTest ? 'fa-solid fa-laptop-code text-sky-400 text-xs' : 'fa-solid fa-user-check text-emerald-400 text-xs';
            if (label) {
                const roleShort = isTest
                    ? 'Локально'
                    : (activeSession.role === 'admin' ? 'Админ' : (activeSession.role === 'master' ? 'Мастер' : 'Менеджер'));
                label.textContent = `${activeSession.login} (${roleShort})`;
            }
            if (logoutBtn) logoutBtn.classList.remove('hidden');
            if (footerMode) {
                const cityScopeText = isCityRestrictedForCurrentUser()
                    ? `города: ${getPermittedCitiesForCurrentUser().join(', ') || 'нет'}`
                    : 'все города';
                footerMode.textContent = isTest
                    ? `Локальная сессия «${activeSession.workspace}» • ${activeSession.login} • ${cityScopeText}`
                    : `БД u3747302_default «${activeSession.workspace}» • ${activeSession.login} • ${cityScopeText}`;
            }
            setOnlineBadge(isTest ? 'local' : 'online', isTest ? 'Локальный режим' : 'БД Online • Синхр.');
        } else {
            if (dot) dot.className = 'w-2 h-2 rounded-full bg-slate-400';
            if (icon) icon.className = 'fa-solid fa-right-to-bracket text-sky-400 text-xs';
            if (label) label.textContent = 'Вход';
            if (logoutBtn) logoutBtn.classList.add('hidden');
            if (footerMode) footerMode.textContent = 'Локальный режим (данные хранятся в этом браузере)';
            setOnlineBadge(isOnlineReady ? 'online' : 'offline', isOnlineReady ? 'БД Online' : 'Локально');
        }
    }

    window.disconnectCloudSession = function () {
        stopCloudListeners();
        activeSession = null;
        currentAuthRole = 'guest';
        currentAuthLogin = '';
        localStorage.removeItem(CLOUD_SESSION_KEY);
        updateCloudUIState();
        syncCitiesDropdowns();
        if (typeof applyUserPermissionsToUI === 'function') applyUserPermissionsToUI();
        renderOrgHeader();
        updateStats();
        renderTable();
        updateAuthGateVisibility();
        showToast('Вы вышли из учётной записи журнала', 'info');
        openCloudAccessModal();
    };

    window.syncSingleTicketToCloud = async function (ticket) {
        if (!activeSession || isLocalTestSession() || !ticket || !ticket.id) return;
        knownTicketStates.set(ticket.id, `${ticket.status}_${new Date().toISOString()}`);
        try {
            await apiCall('save_ticket', {
                workspace: activeSession.workspace,
                login: activeSession.login,
                ticket
            });
        } catch (err) {
            console.error('Ошибка сохранения заявки в БД:', err);
            showToast(err.message || 'Ошибка записи в базу данных', 'error');
        }
    };

    window.syncMoveTicketToTrashCloud = async function (trashedTicket) {
        if (!activeSession || isLocalTestSession() || !trashedTicket || !trashedTicket.id) return;
        try {
            await apiCall('move_to_trash', {
                workspace: activeSession.workspace,
                ticket: trashedTicket
            });
            lastTicketsHash = JSON.stringify(tickets);
            lastTrashHash = JSON.stringify(trashedTickets);
        } catch (err) {
            console.error('Ошибка переноса в корзину БД:', err);
        }
    };

    window.syncRestoreTicketFromTrashCloud = async function (restoredTicket) {
        if (!activeSession || isLocalTestSession() || !restoredTicket || !restoredTicket.id) return;
        try {
            await apiCall('restore_from_trash', {
                workspace: activeSession.workspace,
                ticket: restoredTicket
            });
            lastTicketsHash = JSON.stringify(tickets);
            lastTrashHash = JSON.stringify(trashedTickets);
        } catch (err) {
            console.error('Ошибка восстановления из корзины БД:', err);
        }
    };

    window.removeExpiredTrashFromCloud = async function (ticketId) {
        if (!activeSession || isLocalTestSession() || !ticketId) return;
        try {
            await apiCall('delete_trash', {
                workspace: activeSession.workspace,
                id: ticketId
            });
        } catch (err) {
            console.error('Ошибка удаления из корзины БД:', err);
        }
    };

    window.uploadLocalTicketsToCloud = async function () {
        if (!activeSession) {
            showToast('Сначала выполните вход по логину', 'error');
            return;
        }
        if (isLocalTestSession()) {
            showToast('В локальной сессии выгрузка в БД отключена', 'info');
            return;
        }
        if (!tickets.length) {
            showToast('Нет заявок для выгрузки', 'info');
            return;
        }
        try {
            await apiCall('bulk_tickets', {
                workspace: activeSession.workspace,
                tickets
            });
            await pullStateFromServer(false);
            showToast(`Выгружено заявок в базу: ${tickets.length}`, 'success');
        } catch (err) {
            showToast(err.message || 'Ошибка выгрузки заявок в БД', 'error');
        }
    };

    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && activeSession && !isLocalTestSession()) {
            pullStateFromServer(false);
        }
    });

    if (document.readyState === 'loading') {
        window.addEventListener('DOMContentLoaded', initCloudEngine);
    } else {
        initCloudEngine();
    }
})();

// ==========================================
// ОБЛАЧНОЕ ХРАНИЛИЩЕ ФАЙЛОВ (КВОТА 10 ГБ)
// ==========================================
const CLOUD_QUOTA_LIMIT_BYTES = 10 * 1024 * 1024 * 1024; // 10 ГБ
let cachedCloudFiles = [];

function formatBytesRu(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return `${b} Б`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} КБ`;
    if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} МБ`;
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
}

function getActiveWorkspaceCode() {
    try {
        const s = JSON.parse(localStorage.getItem('domofon_cloud_session_v2') || '{}');
        return (s.workspace || 'INGRIA-MAIN').toUpperCase();
    } catch (e) {
        return 'INGRIA-MAIN';
    }
}

async function refreshCloudFilesUI() {
    const ws = getActiveWorkspaceCode();
    try {
        const res = await fetch(`api.php?action=cloud_list&workspace=${encodeURIComponent(ws)}`);
        const data = await res.json();
        if (!res.ok || !data.ok) {
            if (data?.error) showToast(data.error, 'error');
            return;
        }

        const quotaBytes = Number(data.quota?.quota_bytes || CLOUD_QUOTA_LIMIT_BYTES);
        const usedBytes = Number(data.quota?.used_bytes || 0);
        const pct = Math.min(100, (usedBytes / quotaBytes) * 100);

        const headerBadge = document.getElementById('headerCloudQuotaText');
        if (headerBadge) {
            headerBadge.textContent = `${(usedBytes / (1024 ** 3)).toFixed(2)}/10 ГБ`;
        }

        const summaryEl = document.getElementById('cloudQuotaSummary');
        const pctEl = document.getElementById('cloudQuotaPercent');
        const barEl = document.getElementById('cloudQuotaBar');
        if (summaryEl) summaryEl.textContent = `Использовано: ${formatBytesRu(usedBytes)} из ${formatBytesRu(quotaBytes)}`;
        if (pctEl) pctEl.textContent = `${pct.toFixed(1)}%`;
        if (barEl) {
            barEl.style.width = `${pct}%`;
            barEl.className = `h-full transition-all duration-300 ${pct > 90 ? 'bg-rose-500' : (pct > 70 ? 'bg-amber-500' : 'bg-sky-500')}`;
        }

        cachedCloudFiles = data.files || [];
        filterCloudFilesLocal();
    } catch (e) {
        console.error('Ошибка загрузки списка облачных файлов:', e);
    }
}

function filterCloudFilesLocal() {
    const listEl = document.getElementById('cloudFilesList');
    const countEl = document.getElementById('cloudFilesCountInfo');
    if (!listEl) return;

    const ws = getActiveWorkspaceCode();
    const q = (document.getElementById('cloudSearchInput')?.value || '').trim().toLowerCase();
    const filtered = cachedCloudFiles.filter(f => {
        if (!q) return true;
        return `${f.original_name} ${f.ticket_id || ''} ${f.uploaded_by || ''}`.toLowerCase().includes(q);
    });

    if (countEl) countEl.textContent = `Файлов в облаке: ${filtered.length} из ${cachedCloudFiles.length}`;

    if (!filtered.length) {
        listEl.innerHTML = '<div class="py-10 text-center text-slate-400">Файлы не найдены. Нажмите «Загрузить файл», чтобы сохранить документ, фото или схему.</div>';
        return;
    }

    listEl.innerHTML = filtered.map(f => {
        const displayDate = f.created_at_iso
            ? formatDisplayDateTime(f.created_at_iso)
            : (f.created_at ? formatDisplayDateTime(new Date(Number(f.created_at)).toISOString()) : '—');
        return `
        <div class="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between gap-3">
            <div class="min-w-0">
                <div class="font-semibold text-slate-800 truncate">${escapeHtml(f.original_name)}</div>
                <div class="text-[11px] text-slate-500">
                    ${formatBytesRu(f.file_size)} • загрузил: ${escapeHtml(f.uploaded_by || '—')} • ${escapeHtml(displayDate)}
                    ${f.ticket_id ? ` • заявка: <span class="font-mono text-blue-600">${escapeHtml(f.ticket_id)}</span>` : ''}
                </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
                <a href="api.php?action=cloud_download&workspace=${encodeURIComponent(ws)}&id=${encodeURIComponent(f.id)}" class="px-2.5 py-1.5 bg-sky-50 hover:bg-sky-100 text-sky-700 rounded-lg font-medium">
                    <i class="fa-solid fa-download mr-1"></i>Скачать
                </a>
                <button onclick="deleteCloudFile('${escapeHtml(f.id)}')" class="px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-lg font-medium cursor-pointer" title="Удалить файл">
                    <i class="fa-solid fa-trash-can"></i>
                </button>
            </div>
        </div>
    `;
    }).join('');
}

async function handleCloudFileUpload(event) {
    const files = Array.from(event.target.files || []);
    if (!files.length) return;
    const ws = getActiveWorkspaceCode();
    const ticketId = document.getElementById('cloudAttachTicketId')?.value.trim() || '';

    for (const file of files) {
        const formData = new FormData();
        formData.append('workspace', ws);
        formData.append('login', currentAuthLogin || orgSettings.dispatcher || 'user');
        if (ticketId) formData.append('ticket_id', ticketId);
        formData.append('file', file);

        try {
            const res = await fetch('api.php?action=cloud_upload', { method: 'POST', body: formData });
            const data = await res.json();
            if (!res.ok || !data.ok) {
                showToast(data.error || `Ошибка загрузки «${file.name}»`, 'error');
                break;
            }
            showToast(`Файл «${file.name}» сохранён в облако`, 'success');
        } catch (e) {
            showToast(`Ошибка сети при загрузке «${file.name}»`, 'error');
            break;
        }
    }

    event.target.value = '';
    await refreshCloudFilesUI();
}

async function deleteCloudFile(id) {
    const ws = getActiveWorkspaceCode();
    try {
        const res = await fetch('api.php?action=cloud_delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ workspace: ws, id })
        });
        const data = await res.json();
        if (data.ok) {
            showToast('Файл удалён, место в квоте 10 ГБ освобождено', 'info');
            await refreshCloudFilesUI();
        } else {
            showToast(data.error || 'Не удалось удалить файл', 'error');
        }
    } catch (e) {
        showToast('Ошибка удаления файла', 'error');
    }
}

function openCloudStorageModal() {
    document.getElementById('cloudStorageModal')?.classList.remove('hidden');
    refreshCloudFilesUI();
}

function closeCloudStorageModal() {
    document.getElementById('cloudStorageModal')?.classList.add('hidden');
}

window.addEventListener('DOMContentLoaded', () => {
    setTimeout(refreshCloudFilesUI, 600);
});