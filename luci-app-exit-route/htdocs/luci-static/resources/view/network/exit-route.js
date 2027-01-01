'use strict';
'require view';
'require form';
'require uci';
'require fs';
'require dom';
'require poll';
'require network';
'require ui';

var script = '/etc/scripts/exit-route.sh';
var initScript = '/etc/init.d/exit-route';

function parseStatus(text) {
    var state = { exits: [] };
    var hops = {};
    text.split(/\r?\n/).forEach(function (line) {
        if (line.indexOf('EXIT\t') === 0) {
            var fields = line.split('\t');
            if (fields.length === 4)
                state.exits.push({ name: fields[1], reachable: fields[2] === '1' });
        } else if (line.indexOf('HOP\t') === 0) {
            var hopFields = line.split('\t');
            if (hopFields.length === 4)
                hops[hopFields[1]] = {
                    device: hopFields[3] === '-' ? null : hopFields[3],
                };
        } else {
            var pos = line.indexOf('=');
            if (pos >= 0) state[line.slice(0, pos)] = line.slice(pos + 1);
        }
    });
    state.exits.forEach(function (e) {
        e.hop = hops[e.name] || null;
    });
    return state;
}

function status() {
    return fs.exec(script, ['status']).then(function (result) {
        if (result.code !== 0)
            throw new Error((result.stderr || result.stdout || _('Command failed')).trim());
        var parsed = parseStatus(result.stdout || '');
        // The page only supports the current service status contract.
        ['MODE', 'SELECTED', 'ACTIVE', 'AUTO_EFFECTIVE', 'APPLY', 'ERROR'].forEach(function (key) {
            if (!Object.prototype.hasOwnProperty.call(parsed, key))
                throw new Error('Missing exit-route status field: ' + key);
        });
        if (!parsed.exits.length) throw new Error('Missing EXIT records in exit-route status');
        return parsed;
    });
}

function serviceState() {
    return Promise.all(
        ['status', 'enabled'].map(function (action) {
            return fs
                .exec(initScript, [action])
                .then(function (result) {
                    return typeof result.code === 'number' && result.code >= 0
                        ? result.code === 0
                        : null;
                })
                .catch(function () {
                    return null;
                });
        }),
    ).then(function (results) {
        return { running: results[0], enabled: results[1] };
    });
}

function validIPv4(ip) {
    if (typeof ip !== 'string') return false;
    var parts = ip.split('.');
    return (
        parts.length === 4 &&
        parts.every(function (part) {
            return /^(0|[1-9][0-9]{0,2})$/.test(part) && +part <= 255;
        }) &&
        +parts[0] > 0 &&
        +parts[0] !== 127 &&
        +parts[0] < 224
    );
}

function hostAddresses(hosts) {
    var byIP = {};
    if (!hosts) return [];
    hosts.getMACHints().forEach(function (hint) {
        var ip = hosts.getIPAddrByMACAddr(hint[0]);
        if (validIPv4(ip)) {
            var hostname = hosts.getHostnameByIPAddr(ip);
            byIP[ip] = hostname ? hostname + ' (' + ip + ')' : ip;
        }
    });
    return Object.keys(byIP)
        .sort(function (a, b) {
            return byIP[a].localeCompare(byIP[b]);
        })
        .map(function (ip) {
            return [ip, byIP[ip]];
        });
}

function asList(value) {
    if (Array.isArray(value)) return value.slice();
    return typeof value === 'string' && value !== '' ? value.split(/\s+/) : [];
}

function describePolicy(mode, exit) {
    if (mode === 'AUTO' || mode === 'DIRECT') return mode;
    if (
        ['SPLIT_FAIL_OPEN', 'SPLIT_FAIL_CLOSED', 'EXIT_FAIL_OPEN', 'EXIT_FAIL_CLOSED'].indexOf(
            mode,
        ) >= 0
    )
        return mode + ' ' + (exit || '-');
    return '-';
}

function activeRoute(state) {
    var active = state.ACTIVE || 'DISABLED';
    if (state.MODE === 'DIRECT') return 'WAN';
    if (active !== 'DISABLED') return active;
    if (state.MODE === 'SPLIT_FAIL_CLOSED') return _('Direct: WAN; other: BLOCKED');
    if (state.MODE === 'EXIT_FAIL_CLOSED') return _('BLOCKED');
    if (state.MODE === 'EXIT_FAIL_OPEN') return _('WAN (direct BLOCKED)');
    return 'WAN';
}

// Validate the complete current UCI contract before rendering the editor.
function validateExitRouteConfig() {
    var allowed = {
        state: ['table', 'interval', 'mode', 'exit', 'auto_exit'],
        exit: ['prefix', 'policy', 'interface'],
        device: ['ip', 'mode', 'exit', 'auto_exit', 'disabled'],
        access_device: ['group', 'user', 'ip', 'src', 'mode', 'exit', 'auto_exit', 'disabled'],
    };
    var validModes = [
        'DIRECT',
        'AUTO',
        'SPLIT_FAIL_OPEN',
        'SPLIT_FAIL_CLOSED',
        'EXIT_FAIL_OPEN',
        'EXIT_FAIL_CLOSED',
    ];
    var fixed = ['SPLIT_FAIL_OPEN', 'SPLIT_FAIL_CLOSED', 'EXIT_FAIL_OPEN', 'EXIT_FAIL_CLOSED'];
    var sections = uci.sections('exit_route');
    var exits = uci.sections('exit_route', 'exit').map(function (s) {
        return s['.name'];
    });
    var stateCount = 0;
    var policyIPs = {};
    sections.forEach(function (section) {
        var kind = section['.type'];
        var name = section['.name'];
        if (!Object.prototype.hasOwnProperty.call(allowed, kind))
            throw new Error('Unsupported exit_route section: ' + kind);
        if (kind === 'state') {
            stateCount++;
            if (name !== 'main') throw new Error('Unsupported exit_route state: ' + name);
        }
        if ((kind === 'device' || kind === 'access_device') && section['.anonymous'] === false)
            throw new Error('exit_route client sections must be anonymous: ' + name);
        Object.keys(section).forEach(function (key) {
            if (key.charAt(0) === '.') return;
            if (allowed[kind].indexOf(key) < 0)
                throw new Error('Unsupported exit_route option: ' + name + '.' + key);
        });
        if (kind !== 'state' && kind !== 'device' && kind !== 'access_device') return;
        var mode = section.mode;
        if (validModes.indexOf(mode) < 0 && !(kind === 'access_device' && mode === 'DEFAULT'))
            throw new Error('Invalid exit_route mode: ' + (mode || '(missing)'));
        if (fixed.indexOf(mode) >= 0 && exits.indexOf(section.exit) < 0)
            throw new Error('Invalid EXIT selection for ' + name);
        if (section.exit != null && exits.indexOf(section.exit) < 0)
            throw new Error('Unknown EXIT selection for ' + name);
        var list = asList(section.auto_exit);
        if (
            list.some(function (item, i) {
                return exits.indexOf(item) < 0 || list.indexOf(item) !== i;
            })
        )
            throw new Error('Invalid auto_exit for ' + name);
        if (kind === 'state' && !list.length) throw new Error('Missing exit_route.main.auto_exit');
        if (
            (kind === 'device' || kind === 'access_device') &&
            section.disabled != null &&
            section.disabled !== '0' &&
            section.disabled !== '1'
        )
            throw new Error('Invalid disabled flag for ' + name);
        if (kind === 'device') {
            if (!validIPv4(section.ip) || policyIPs[section.ip])
                throw new Error('Invalid or duplicate device IPv4: ' + section.ip);
            policyIPs[section.ip] = true;
        }
        if (kind === 'access_device') {
            if (!section.group || !section.user)
                throw new Error('Missing Access identity for ' + name);
            if (section.src !== 'TrustedAccess' && section.src !== 'TransitAccess')
                throw new Error('Invalid Access source zone for ' + name);
            if (!validIPv4(section.ip) || policyIPs[section.ip])
                throw new Error('Invalid or duplicate Access IPv4: ' + section.ip);
            policyIPs[section.ip] = true;
        }
    });
    if (stateCount !== 1) throw new Error('exit_route requires one state main section');
}

function stateLabel(value, yes, no) {
    return value === true ? yes : value === false ? no : _('Unknown');
}

// Small circular status mark; use the same icon in AUTO and Exit status.
// LuCI owns the surrounding form widgets; no external CSS or icon library.
function healthIcon(reachable, name) {
    var variant =
        reachable === true ? 'available' : reachable === false ? 'unavailable' : 'unknown';
    return E('span', {
        class: 'exit-route-health-icon exit-route-health-icon--' + variant,
        role: 'img',
        'data-exit-route-health': name || null,
        'aria-label':
            reachable === true
                ? _('Available')
                : reachable === false
                  ? _('Unavailable')
                  : _('Unknown'),
    });
}

function cbiRow(label, content) {
    return E('div', { class: 'cbi-value' }, [
        E('label', { class: 'cbi-value-title' }, [label]),
        E('div', { class: 'cbi-value-field' }, content),
    ]);
}

// Keep LuCI's native radio widget (UCI binding, dependencies and validation),
// while presenting the choices as a single compact segmented control.
function styleRoutingMode(option) {
    option.widget = 'radio';
    option.orientation = 'horizontal';
    var nativeRenderWidget = option.renderWidget;
    option.renderWidget = function (sectionId, optionIndex, cfgvalue) {
        var widget = nativeRenderWidget.call(this, sectionId, optionIndex, cfgvalue);
        widget.classList.add('exit-route-segmented');
        widget.querySelectorAll('.cbi-radio').forEach(function (item) {
            var input = item.querySelector('input');
            var caption = item.lastElementChild;
            if (input && caption) input.setAttribute('aria-label', caption.textContent);
        });
        return widget;
    };
}

return view.extend({
    load: function () {
        return Promise.all([
            uci.load('exit_route').then(validateExitRouteConfig),
            status().catch(function (err) {
                return { exits: [], error: err.message };
            }),
            network.getHostHints().catch(function () {
                return null;
            }),
            serviceState(),
        ]);
    },

    effectiveAutoOrder: function () {
        return asList(uci.get('exit_route', 'main', 'auto_exit'));
    },

    // Only explicit form actions can write pending UCI. Block concurrent
    // input (including the top LuCI Apply menu) until the operation finishes.
    runExclusive: function (action) {
        var self = this;
        if (this.busy) return Promise.reject(new Error(_('Saving changes to pending UCI...')));
        this.busy = true;
        var wasInert = document.body.inert;
        document.body.inert = true;
        return Promise.resolve()
            .then(action)
            .finally(function () {
                document.body.inert = wasInert;
                self.busy = false;
            });
    },

    reloadForm: function () {
        var self = this;
        uci.unload('exit_route');
        return uci
            .load('exit_route')
            .then(function () {
                self.autoOrder = self.effectiveAutoOrder();
                self.updateExitStatus(self.exitState);
                return self.formMap.load();
            })
            .then(function () {
                return self.formMap.reset();
            });
    },

    // Use the native Map.save path for the entire form. Its callback runs
    // only after all parent fields have been parsed and before UCI save.
    saveForm: function (change) {
        var self = this;
        var submitted = false;
        return this.formMap
            .save(function () {
                submitted = true;
                if (JSON.stringify(self.effectiveAutoOrder()) !== JSON.stringify(self.autoOrder))
                    uci.set('exit_route', 'main', 'auto_exit', self.autoOrder.slice());
                if (change) change();
                validateExitRouteConfig();
            }, true)
            .then(function () {
                return ui.changes.init();
            })
            .catch(function (err) {
                // Parsing may have partially populated the shared UCI cache.
                // Discard those writes but keep the visible draft on a parse error.
                // After RPC failure, reload the actual pending configuration;
                // UCI operations are not a transaction.
                if (!submitted) {
                    uci.unload('exit_route');
                    return uci.load('exit_route').then(function () {
                        throw err;
                    });
                }
                return self
                    .reloadForm()
                    .then(function () {
                        return ui.changes.init();
                    })
                    .then(function () {
                        throw err;
                    });
            });
    },

    notifySaveError: function (err) {
        ui.addNotification(null, E('p', {}, [err.message || String(err)]), 'danger');
    },

    // Global and per-client AUTO orders are local drafts until Save.
    renderAutoOrderWidget: function (sectionId, field) {
        var self = this;
        var isDevice = sectionId != null;
        var stored = isDevice
            ? asList(field.map.data.get(field.map.config, sectionId, 'auto_exit'))
            : [];
        var order = (stored.length ? stored : this.autoOrder).slice();
        var summary = E('div', { class: 'exit-route-auto-summary' });
        var rows = E('div', { class: 'exit-route-auto-list' });
        var dragged = null;
        var hoverRow = null;

        function clearDropHighlight() {
            if (hoverRow) hoverRow.style.boxShadow = '';
            hoverRow = null;
        }

        function indicateDrop(row, below) {
            if (hoverRow !== row) clearDropHighlight();
            hoverRow = row;
            row.style.boxShadow = below ? 'inset 0 -2px #00a8d6' : 'inset 0 2px #00a8d6';
        }

        function touchTarget(y) {
            var elements = rows.querySelectorAll('[data-auto-exit]');
            for (var i = 0; i < elements.length; i++) {
                var rect = elements[i].getBoundingClientRect();
                if (y >= rect.top && y <= rect.bottom)
                    return {
                        row: elements[i],
                        name: elements[i].getAttribute('data-auto-exit'),
                        below: y >= rect.top + rect.height / 2,
                    };
            }
            return null;
        }

        function changeOrder(next) {
            if (
                self.formMap.readonly ||
                !next.length ||
                JSON.stringify(order) === JSON.stringify(next)
            )
                return;
            order = next;
            if (isDevice) {
                field._autoState.order = order.slice();
                refresh();
            } else {
                self.autoOrder = order.slice();
                refresh();
                self.updateExitStatus(self.exitState);
            }
        }

        function reorder(from, to, below) {
            if (from === to) return;
            var updated = order.slice();
            var idx = updated.indexOf(from);
            if (idx < 0 || updated.indexOf(to) < 0) return;
            updated.splice(idx, 1);
            updated.splice(updated.indexOf(to) + (below ? 1 : 0), 0, from);
            changeOrder(updated);
        }

        function renderRows() {
            var items = order.map(function (name, i) {
                var state = (self.exitState.exits || []).filter(function (e) {
                    return e.name === name;
                })[0];
                var controls = [
                    E(
                        'button',
                        {
                            type: 'button',
                            class: 'cbi-button drag-handle exit-route-auto-action exit-route-drag-handle',
                            title: _('Drag to reorder'),
                            'aria-label': _('Drag to reorder') + ': ' + name,
                            draggable: true,
                            style:
                                'cursor:grab;user-select:none;-webkit-user-select:none;' +
                                'touch-action:none',
                            dragstart: function (ev) {
                                dragged = name;
                                ev.dataTransfer.effectAllowed = 'move';
                                ev.dataTransfer.setData('text/plain', name);
                            },
                            dragend: function () {
                                dragged = null;
                                clearDropHighlight();
                            },
                            touchstart: function () {
                                dragged = name;
                            },
                            touchmove: function (ev) {
                                if (dragged !== name || !ev.touches.length) return;
                                ev.preventDefault();
                                var target = touchTarget(ev.touches[0].clientY);
                                if (target && target.name !== name)
                                    indicateDrop(target.row, target.below);
                                else clearDropHighlight();
                            },
                            touchend: function (ev) {
                                if (dragged !== name) return;
                                var touch = ev.changedTouches[0];
                                var target = touch && touchTarget(touch.clientY);
                                dragged = null;
                                clearDropHighlight();
                                if (target) reorder(name, target.name, target.below);
                            },
                            touchcancel: function () {
                                dragged = null;
                                clearDropHighlight();
                            },
                        },
                        ['\u2630'],
                    ),
                    E(
                        'button',
                        {
                            type: 'button',
                            class: 'btn cbi-button exit-route-auto-action',
                            disabled: i === 0 ? '' : null,
                            title: _('Move up'),
                            click: function (ev) {
                                ev.preventDefault();
                                var next = order.slice();
                                var tmp = next[i - 1];
                                next[i - 1] = next[i];
                                next[i] = tmp;
                                changeOrder(next);
                            },
                        },
                        ['\u2191'],
                    ),
                    E(
                        'button',
                        {
                            type: 'button',
                            class: 'btn cbi-button exit-route-auto-action',
                            disabled: i === order.length - 1 ? '' : null,
                            title: _('Move down'),
                            click: function (ev) {
                                ev.preventDefault();
                                var next = order.slice();
                                var tmp = next[i + 1];
                                next[i + 1] = next[i];
                                next[i] = tmp;
                                changeOrder(next);
                            },
                        },
                        ['\u2193'],
                    ),
                    E(
                        'button',
                        {
                            type: 'button',
                            class: 'btn cbi-button exit-route-auto-action',
                            disabled: order.length <= 1 ? '' : null,
                            title: _('Exclude from AUTO'),
                            'aria-label': _('Exclude from AUTO'),
                            click: function (ev) {
                                ev.preventDefault();
                                changeOrder(
                                    order.filter(function (s) {
                                        return s !== name;
                                    }),
                                );
                            },
                        },
                        ['\u00d7'],
                    ),
                ];
                return E(
                    'div',
                    {
                        'data-auto-exit': name,
                        dragover: function (ev) {
                            if (!dragged || dragged === name) return;
                            ev.preventDefault();
                            ev.dataTransfer.dropEffect = 'move';
                            var rect = ev.currentTarget.getBoundingClientRect();
                            indicateDrop(
                                ev.currentTarget,
                                ev.clientY >= rect.top + rect.height / 2,
                            );
                        },
                        dragleave: function (ev) {
                            if (!ev.currentTarget.contains(ev.relatedTarget)) clearDropHighlight();
                        },
                        drop: function (ev) {
                            if (!dragged) return;
                            ev.preventDefault();
                            var rect = ev.currentTarget.getBoundingClientRect();
                            var from = dragged;
                            dragged = null;
                            clearDropHighlight();
                            reorder(from, name, ev.clientY >= rect.top + rect.height / 2);
                        },
                        class: 'exit-route-auto-row',
                    },
                    [
                        E('div', { class: 'exit-route-auto-identity' }, [
                            healthIcon(state ? state.reachable : null, name),
                            E('strong', {}, [name]),
                        ]),
                        E('div', { class: 'exit-route-auto-actions' }, controls),
                    ],
                );
            });
            self.exitNames
                .filter(function (name) {
                    return order.indexOf(name) < 0;
                })
                .forEach(function (name) {
                    items.push(
                        E(
                            'div',
                            {
                                class: 'exit-route-auto-row exit-route-auto-row--excluded',
                            },
                            [
                                E('strong', {}, [name]),
                                E(
                                    'button',
                                    {
                                        type: 'button',
                                        class: 'btn cbi-button cbi-button-add',
                                        click: function (ev) {
                                            ev.preventDefault();
                                            changeOrder(order.concat([name]));
                                        },
                                    },
                                    [_('Add to AUTO')],
                                ),
                            ],
                        ),
                    );
                });
            dom.content(rows, items);
        }

        function refresh() {
            if (!isDevice) order = self.autoOrder.slice();
            dom.content(
                summary,
                order.map(function (name, i) {
                    var parts = [E('strong', {}, [name])];
                    if (i)
                        parts.unshift(
                            E('span', { class: 'exit-route-auto-summary-arrow' }, ['\u2192']),
                        );
                    return E('span', { class: 'exit-route-auto-summary-item' }, parts);
                }),
            );
            renderRows();
        }

        var content = [];
        if (isDevice) field._autoState = { order: order.slice() };
        content.push(summary);
        content.push(rows);
        content.push(
            E('p', { class: 'cbi-section-descr' }, [
                isDevice
                    ? _('Initially copied from global AUTO. This order belongs to this client.')
                    : _('The first reachable exit is chosen automatically.'),
            ]),
        );
        refresh();
        return E('div', { class: 'exit-route-auto-editor' }, content);
    },

    render: function (data) {
        var self = this;
        this.exitNames = uci.sections('exit_route', 'exit').map(function (s) {
            return s['.name'];
        });
        this.autoOrder = this.effectiveAutoOrder();
        this.exitState = data[1];
        this.serviceInfo = data[3];
        this.serviceBusy = false;
        this.busy = false;
        this.serviceNode = E('div', { class: 'cbi-section' });
        this.exitStatusNode = E('div');
        var hosts = hostAddresses(data[2]);
        var hostLabels = {};
        hosts.forEach(function (host) {
            hostLabels[host[0]] = host[1];
        });
        var m = new form.Map(
            'exit_route',
            _('Exit Route - Configuration'),
            _(
                'Configure IPv4 exit policies. Save stages changes; routes change only after Save & Apply.',
            ),
        );
        this.formMap = m;
        var s, o;

        var addPolicyFields = function (section, autoOption) {
            var option = section.option(form.ListValue, 'mode', null);
            option.rmempty = false;
            styleRoutingMode(option);
            option.value('DIRECT', 'DIRECT');
            option.value('AUTO', 'AUTO');
            option.value('SPLIT_FAIL_OPEN', 'SPLIT_FAIL_OPEN');
            option.value('SPLIT_FAIL_CLOSED', 'SPLIT_FAIL_CLOSED');
            option.value('EXIT_FAIL_OPEN', 'EXIT_FAIL_OPEN');
            option.value('EXIT_FAIL_CLOSED', 'EXIT_FAIL_CLOSED');
            option.default = 'AUTO';

            option = section.option(form.ListValue, 'exit', _('Exit server'));
            option.rmempty = false;
            option.depends('mode', 'SPLIT_FAIL_OPEN');
            option.depends('mode', 'SPLIT_FAIL_CLOSED');
            option.depends('mode', 'EXIT_FAIL_OPEN');
            option.depends('mode', 'EXIT_FAIL_CLOSED');
            self.exitNames.forEach(function (name) {
                option.value(name, name);
            });

            option = section.option(form.Value, autoOption, _('AUTO order'));
            option.ucioption = 'auto_exit';
            option.rmempty = false;
            option.retain = true;
            option.depends('mode', 'AUTO');
            option.renderWidget = function (section_id) {
                return self.renderAutoOrderWidget(section_id, this);
            };
            option.formvalue = function (section_id) {
                var state = this._autoState;
                if (!state) return asList(this.cfgvalue(section_id));
                return state.order.slice();
            };
        };

        var availableAccessSections = function () {
            return uci.sections('exit_route', 'access_device').filter(function (row) {
                return row.mode === 'DEFAULT';
            });
        };

        var validateAccessSelection = function (section_id, value) {
            return (
                availableAccessSections().some(function (row) {
                    return row['.name'] === value;
                }) || _('Choose an available Access device.')
            );
        };

        var validateDeviceIP = function (sectionId, value) {
            if (!validIPv4(value)) return _('Enter a valid unicast IPv4 address.');
            var duplicates = ['device', 'access_device'].some(function (kind) {
                return uci.sections('exit_route', kind).some(function (row) {
                    return row['.name'] !== sectionId && row.ip === value;
                });
            });
            return duplicates ? _('This IPv4 address already has a policy.') : true;
        };

        var addDisableField = function (section) {
            // Disable only this override; unchecked entries keep their policy.
            var option = section.option(form.Flag, 'disabled', _('Disable'));
            option.editable = true;
            option.default = '0';
            option.enabled = '1';
            option.disabled = '0';
            option.rmempty = true;
        };

        // Both editors use the same local JSONMap, rather than creating a
        // temporary section in the shared UCI cache when Add is opened.
        var openEditor = function (kind, sectionId) {
            var access = kind === 'access_device';
            var existing = sectionId != null;
            var row = existing ? uci.get('exit_route', sectionId) : null;
            var initial = { mode: row ? row.mode : 'AUTO' };
            if (row && row.exit) initial.exit = row.exit;
            if (row && row.auto_exit) initial.auto_exit = asList(row.auto_exit);
            if (row && !access) initial.ip = row.ip;
            var editor = new form.JSONMap({ draft: initial });
            editor.readonly = m.readonly;
            var section = editor.section(form.NamedSection, 'draft', 'draft');
            var option;

            if (!access) {
                option = section.option(form.Value, 'ip', _('IPv4 address'));
                option.rmempty = false;
                option.datatype = 'ip4addr';
                option.description = _('Choose a known device or enter an IPv4 address manually.');
                hosts.forEach(function (host) {
                    option.value(host[0], host[1]);
                });
                option.validate = function (id, value) {
                    return validateDeviceIP(sectionId, value);
                };
            } else if (existing) {
                option = section.option(form.DummyValue, '_access_device', _('Device'));
                option.cfgvalue = function () {
                    return row.group + ' / ' + row.user;
                };
                option = section.option(form.DummyValue, '_access_ip', _('IPv4 address'));
                option.cfgvalue = function () {
                    return row.ip;
                };
            } else {
                option = section.option(form.ListValue, '_access_user', _('Device'));
                option.rmempty = false;
                option.value('', _('-- Please choose --'));
                availableAccessSections().forEach(function (candidate) {
                    option.value(
                        candidate['.name'],
                        candidate.group + ' / ' + candidate.user + ' (' + candidate.ip + ')',
                    );
                });
                option.validate = validateAccessSelection;
            }

            addPolicyFields(section, '_client_auto_order');
            section.children.forEach(function (field) {
                field.forcewrite = true;
            });
            var saveError = E('p', { class: 'alert-message danger', style: 'display:none' });
            var saveEditor = function () {
                saveError.style.display = 'none';
                return self
                    .runExclusive(function () {
                        editor.checkDepends();
                        return editor.parse().then(function () {
                            var draft = editor.data.get(editor.config, 'draft');
                            return self.saveForm(function () {
                                var target = sectionId;
                                if (!access) {
                                    var valid = validateDeviceIP(sectionId, draft.ip);
                                    if (valid !== true) throw new Error(valid);
                                    if (!existing) target = uci.add('exit_route', kind);
                                    uci.set('exit_route', target, 'ip', draft.ip);
                                } else if (!existing) {
                                    target = draft._access_user;
                                    var validSelection = validateAccessSelection(null, target);
                                    if (validSelection !== true) throw new Error(validSelection);
                                }
                                // Access identity and disabled state are not part of
                                // the editor: update only the policy on the same row.
                                ['mode', 'exit', 'auto_exit'].forEach(function (key) {
                                    uci.set('exit_route', target, key, draft[key] || null);
                                });
                            });
                        });
                    })
                    .then(function () {
                        ui.hideModal();
                    })
                    .catch(function (err) {
                        dom.content(saveError, [err.message || String(err)]);
                        saveError.style.display = '';
                    });
            };

            return self
                .runExclusive(function () {
                    return editor.render();
                })
                .then(function (node) {
                    ui.showModal(
                        m.title,
                        [
                            node,
                            saveError,
                            E('div', { class: 'button-row' }, [
                                E(
                                    'button',
                                    {
                                        class: 'btn cbi-button',
                                        click: function () {
                                            if (!self.busy) ui.hideModal();
                                        },
                                    },
                                    [_('Dismiss')],
                                ),
                                ' ',
                                E(
                                    'button',
                                    {
                                        class: 'btn cbi-button cbi-button-positive important',
                                        disabled: m.readonly || null,
                                        click: ui.createHandlerFn(self, saveEditor),
                                    },
                                    [_('Save')],
                                ),
                            ]),
                        ],
                        'cbi-modal',
                    );
                    editor.checkDepends();
                })
                .catch(self.notifySaveError);
        };

        var bindEditor = function (section, kind) {
            section.handleAdd = function () {
                return openEditor(kind, null);
            };
            section.renderMoreOptionsModal = function (sectionId) {
                return openEditor(kind, sectionId);
            };
            section.handleRemove = function (sectionId) {
                return self
                    .runExclusive(function () {
                        return self.saveForm(function () {
                            if (kind === 'device') {
                                uci.remove('exit_route', sectionId);
                            } else {
                                uci.set('exit_route', sectionId, 'mode', 'DEFAULT');
                                ['exit', 'auto_exit', 'disabled'].forEach(function (key) {
                                    uci.set('exit_route', sectionId, key, null);
                                });
                            }
                        });
                    })
                    .catch(self.notifySaveError);
            };
        };

        s = m.section(
            form.NamedSection,
            'main',
            'state',
            _('Global route'),
            _('Select a policy for clients without a device override.'),
        );
        s.anonymous = true;
        o = s.option(form.ListValue, 'mode', null);
        styleRoutingMode(o);
        o.rmempty = false;
        o.value('DIRECT', 'DIRECT');
        o.value('AUTO', 'AUTO');
        o.value('SPLIT_FAIL_OPEN', 'SPLIT_FAIL_OPEN');
        o.value('SPLIT_FAIL_CLOSED', 'SPLIT_FAIL_CLOSED');
        o.value('EXIT_FAIL_OPEN', 'EXIT_FAIL_OPEN');
        o.value('EXIT_FAIL_CLOSED', 'EXIT_FAIL_CLOSED');
        o.default = 'AUTO';

        o = s.option(form.ListValue, 'exit', _('Exit server'));
        o.rmempty = false;
        o.depends('mode', 'SPLIT_FAIL_OPEN');
        o.depends('mode', 'SPLIT_FAIL_CLOSED');
        o.depends('mode', 'EXIT_FAIL_OPEN');
        o.depends('mode', 'EXIT_FAIL_CLOSED');
        this.exitNames.forEach(function (name) {
            o.value(name, name);
        });

        o = s.option(form.DummyValue, '_auto_order', _('AUTO order'));
        o.depends('mode', 'AUTO');
        o.renderWidget = function () {
            return self.renderAutoOrderWidget();
        };

        s = m.section(
            form.NamedSection,
            'main',
            'state',
            _('Exit status'),
            _('Reachability is determined by Babel routes, not by an internet probe.'),
        );
        s.anonymous = true;
        o = s.option(form.DummyValue, '_exit_health', null);
        o.renderWidget = function () {
            return self.exitStatusNode;
        };

        s = m.section(
            form.GridSection,
            'device',
            _('Device routing'),
            _(
                'Per-device policies override the global policy. Add an IPv4 address to create an override.',
            ),
        );
        s.anonymous = true;
        s.addremove = true;
        s.nodescriptions = true;
        bindEditor(s, 'device');

        o = s.option(form.DummyValue, '_device', _('Device'));
        o.modalonly = false;
        o.cfgvalue = function (section_id) {
            var ip = this.map.data.get('exit_route', section_id, 'ip');
            return hostLabels[ip] || ip || '-';
        };

        o = s.option(form.DummyValue, '_policy', _('Routing policy'));
        o.modalonly = false;
        o.cfgvalue = function (section_id) {
            var mode = this.map.data.get('exit_route', section_id, 'mode');
            return describePolicy(mode, this.map.data.get('exit_route', section_id, 'exit'));
        };

        addDisableField(s);

        s = m.section(
            form.GridSection,
            'access_device',
            _('Access routing'),
            _(
                'Per-user Access policies override the global policy. Add an Access user to create an override.',
            ),
        );
        s.anonymous = true;
        s.addremove = true;
        s.nodescriptions = true;
        bindEditor(s, 'access_device');
        s.filter = function (section_id) {
            return this.map.data.get('exit_route', section_id, 'mode') !== 'DEFAULT';
        };
        s.renderSectionAdd = function (extra_class) {
            var section = this;
            var candidates = availableAccessSections();
            var createEl = E('div', { class: 'cbi-section-create' });
            if (extra_class != null) createEl.classList.add(extra_class);
            createEl.appendChild(
                E(
                    'button',
                    {
                        class: 'cbi-button cbi-button-add',
                        title: _('Add'),
                        click: function (ev) {
                            return section.handleAdd(ev);
                        },
                        disabled: section.map.readonly || !candidates.length || null,
                    },
                    [_('Add')],
                ),
            );
            return createEl;
        };

        o = s.option(form.DummyValue, '_access_device', _('Device'));
        o.cfgvalue = function (section_id) {
            var group = this.map.data.get('exit_route', section_id, 'group') || '-';
            var user = this.map.data.get('exit_route', section_id, 'user') || '-';
            return group + ' / ' + user;
        };

        o = s.option(form.DummyValue, '_access_ip', _('IPv4 address'));
        o.cfgvalue = function (section_id) {
            return this.map.data.get('exit_route', section_id, 'ip') || '-';
        };

        o = s.option(form.DummyValue, '_policy', _('Routing policy'));
        o.modalonly = false;
        o.cfgvalue = function (section_id) {
            var mode = this.map.data.get('exit_route', section_id, 'mode');
            return describePolicy(mode, this.map.data.get('exit_route', section_id, 'exit'));
        };

        addDisableField(s);

        this.updateService(data[3]);
        this.updateExitStatus(data[1]);
        poll.add(this.refreshStatus.bind(this), 5);

        return m.render().then(function (node) {
            return E('div', {}, [
                E('link', { rel: 'stylesheet', href: L.resource('view/network/exit-route.css') }),
                E('h2', {}, [_('Exit Route - Status')]),
                self.serviceNode,
                node,
            ]);
        });
    },

    handleSave: function () {
        var self = this;
        return this.runExclusive(function () {
            return self.saveForm();
        }).catch(function (err) {
            self.notifySaveError(err);
            throw err; // Do not let native Save & Apply continue on failure.
        });
    },

    handleReset: function () {
        var self = this;
        return this.runExclusive(function () {
            return self.reloadForm();
        }).catch(self.notifySaveError);
    },

    handleServiceAction: function (action) {
        var self = this;
        this.serviceBusy = true;
        this.updateService(this.serviceInfo);
        return fs
            .exec(initScript, [action])
            .then(function (result) {
                if (result.code !== 0)
                    throw new Error((result.stderr || result.stdout || _('Command failed')).trim());
            })
            .catch(function (err) {
                ui.addNotification(null, E('p', {}, [err.message]), 'danger');
            })
            .then(function () {
                return self.refreshStatus();
            })
            .finally(function () {
                self.serviceBusy = false;
                self.updateService(self.serviceInfo);
            });
    },

    updateService: function (state) {
        this.serviceInfo = state;
        var self = this;
        var control = [
            {
                action: 'start',
                caption: _('Start'),
                cls: 'positive',
                disabled: state.running !== false,
            },
            {
                action: 'restart',
                caption: _('Restart'),
                cls: 'action',
                disabled: state.running !== true,
            },
            {
                action: 'stop',
                caption: _('Stop'),
                cls: 'negative',
                disabled: state.running !== true,
            },
            {
                action: 'enable',
                caption: _('Enable'),
                cls: 'positive',
                disabled: state.enabled !== false,
            },
            {
                action: 'disable',
                caption: _('Disable'),
                cls: 'negative',
                disabled: state.enabled !== true,
            },
        ];
        var apply = this.exitState || {};
        var mode = apply.error ? _('Unknown') : describePolicy(apply.MODE, apply.SELECTED);
        var route = apply.error ? _('Unknown') : activeRoute(apply);
        var summary = [
            E('div', {}, [
                E('strong', {}, [stateLabel(state.running, _('Running.'), _('Stopped.'))]),
                ' ',
                stateLabel(state.enabled, _('Autostart is enabled.'), _('Autostart is disabled.')),
            ]),
            E('div', {}, [
                _('Configured mode') + ': ',
                E('strong', {}, [mode]),
                ' \u00b7 ',
                _('Last known route') + ': ',
                E('strong', {}, [route]),
            ]),
        ];
        if (apply.APPLY === 'ERROR' && apply.ERROR && apply.ERROR !== 'none')
            summary.push(E('div', { class: 'alert-message warning' }, [apply.ERROR]));
        var content = [
            cbiRow(_('Exit Route'), summary),
            cbiRow(_('Service control'), [
                E('div', { class: 'exit-route-service-controls' }, [
                    E(
                        'div',
                        { class: 'exit-route-service-group' },
                        control.slice(0, 3).map(function (c) {
                            return E(
                                'button',
                                {
                                    type: 'button',
                                    class: 'btn cbi-button cbi-button-' + c.cls,
                                    disabled: self.serviceBusy || c.disabled ? '' : null,
                                    click: ui.createHandlerFn(
                                        self,
                                        'handleServiceAction',
                                        c.action,
                                    ),
                                },
                                [c.caption],
                            );
                        }),
                    ),
                    E(
                        'div',
                        { class: 'exit-route-service-group exit-route-service-group--boot' },
                        control.slice(3).map(function (c) {
                            return E(
                                'button',
                                {
                                    type: 'button',
                                    class: 'btn cbi-button cbi-button-' + c.cls,
                                    disabled: self.serviceBusy || c.disabled ? '' : null,
                                    click: ui.createHandlerFn(
                                        self,
                                        'handleServiceAction',
                                        c.action,
                                    ),
                                },
                                [c.caption],
                            );
                        }),
                    ),
                ]),
            ]),
        ];
        dom.content(this.serviceNode, content);
    },

    updateExitStatus: function (state) {
        this.exitState = state;
        var byName = {};
        (state.exits || []).forEach(function (e) {
            byName[e.name] = e;
        });
        document.querySelectorAll('[data-exit-route-health]').forEach(function (mark) {
            var name = mark.getAttribute('data-exit-route-health');
            var entry = byName[name];
            var fresh = healthIcon(!state.error && entry ? entry.reachable : null, name);
            if (mark.className !== fresh.className) mark.replaceWith(fresh);
        });
        if (state.error) {
            dom.content(this.exitStatusNode, [
                E('p', { class: 'cbi-section-descr' }, [state.error]),
            ]);
            return;
        }
        var order = this.autoOrder.concat(
            this.exitNames.filter(function (name) {
                return this.autoOrder.indexOf(name) < 0;
            }, this),
        );
        var tiles = order.map(function (name) {
            var entry = byName[name];
            var reachable = entry ? entry.reachable : null;
            var caption = !entry ? _('Unknown') : reachable ? _('Available') : _('Unavailable');
            var color = !entry ? '#777' : reachable ? '#2e9d51' : '#dc3545';
            var details = [];
            if (reachable && entry.hop && entry.hop.device) {
                details.push(
                    E('div', { class: 'exit-route-status-interface' }, [
                        _('Interface') + ': ' + entry.hop.device,
                    ]),
                );
            }
            return E('div', { class: 'exit-route-status-tile' }, [
                healthIcon(reachable),
                E(
                    'div',
                    { class: 'exit-route-status-detail' },
                    [
                        E('strong', {}, [name]),
                        E('div', { class: 'exit-route-status-text', style: 'color:' + color }, [
                            caption,
                        ]),
                    ].concat(details),
                ),
            ]);
        });
        dom.content(this.exitStatusNode, [E('div', { class: 'exit-route-status-grid' }, tiles)]);
    },

    refreshStatus: function () {
        var self = this;
        return Promise.all([
            status().catch(function (err) {
                return { exits: [], error: err.message };
            }),
            serviceState(),
        ]).then(function (result) {
            self.updateExitStatus(result[0]);
            self.updateService(result[1]);
        });
    },
});
