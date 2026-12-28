// SPDX-License-Identifier: GPL-3.0-or-later
// Optional Podman containers top-bar indicator using async libpod UNIX socket REST calls.

import GLib from 'gi://GLib';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { parse_podman_containers } from '../../../core/tray/service_parsers.js';
import { append_tray_menu_items } from '../../tray/menu_builder.js';
import { ServiceButton, add_menu_item, http_unix_async, systemd_unit_action_async } from './service_base.js';
import { WrappedIndicator } from './systemd_caffeine.js';

const CONTAINERS_PATH = '/v4.0.0/libpod/containers/json?all=true';
const ROOT_PODMAN_SOCK = '/run/podman/podman.sock';

export class PodmanIndicator extends WrappedIndicator {
    constructor(settings, extension, extras = {}) {
        super(settings, extension);
        this._sock_path = null; this._poll_gen = 0; this._skip_root_sock = false;
        this._btn = new ServiceButton(settings, extension, {
            drawer_key: 'podman', area_id: 'tray-podman', title: 'Podman',
            icon_file: 'tray-podman-symbolic.svg', fallback_icon: 'package-x-generic-symbolic',
            default_summary: { ...parse_podman_containers([], false), needs_attention: false },
            is_enabled: (s) => s.show_podman_indicator(),
            on_init: () => { if (!this._btn.is_hidden) this._poll(this._btn.cancel); },
            on_teardown: () => { this._poll_gen += 1; this._sock_path = null; this._skip_root_sock = false; },
            on_visibility_changed: (vis) => {
                if (!vis) { this._poll_gen += 1; this._btn.cancel_poll(); }
                else this._poll(this._btn.cancel);
            },
            on_middle_click: () => this._poll(this._btn.cancel),
            on_menu_open: (menu, opened) => { this._rebuild_menu(menu); if (opened) this._poll(this._btn.cancel); },
        }, extras);
    }

    _socket_candidates() {
        const list = [GLib.build_filenamev([GLib.get_user_runtime_dir(), 'podman', 'podman.sock'])];
        if (!this._skip_root_sock) list.push(ROOT_PODMAN_SOCK);
        return list;
    }
    async _poll(cancel) {
        if (!cancel || cancel.is_cancelled() || this._destroyed || !this._btn.active || this._btn.is_hidden) return;
        this._btn.cancel_poll();
        const gen = (this._poll_gen += 1);
        let resp = null;
        let active_sock = null;
        for (const sock of this._socket_candidates()) {
            resp = await http_unix_async(sock, 'GET', CONTAINERS_PATH, 'd', null, cancel);
            if (gen !== this._poll_gen || cancel.is_cancelled() || this._destroyed || !this._btn.active) return;
            if (resp?.denied && sock === ROOT_PODMAN_SOCK) this._skip_root_sock = true;
            if (resp && resp.status >= 200 && resp.status < 300) {
                active_sock = sock;
                break;
            }
        }
        this._sock_path = active_sock;
        let arr = [];
        if (active_sock && resp?.body) {
            try { arr = JSON.parse(resp.body); }
            catch (_err) { arr = []; }
        }
        const summary = parse_podman_containers(arr, Boolean(active_sock));
        this._btn.set_summary({ ...summary, needs_attention: false });
        if (!this._btn.is_hidden) this._btn.schedule_poll(active_sock ? 10000 : 30000, (c) => this._poll(c));
    }
    async _container_action(id, action) {
        const cancel = this._btn.cancel;
        if (!cancel || cancel.is_cancelled() || this._destroyed || !this._sock_path || !id) return;
        const path = `/v4.0.0/libpod/containers/${encodeURIComponent(id)}/${action}`;
        await http_unix_async(this._sock_path, 'POST', path, 'd', '', cancel);
        if (!cancel.is_cancelled() && !this._destroyed && this._btn.active) {
            this._btn.schedule_poll(1000, (c) => this._poll(c));
        }
    }
    _rebuild_menu(menu) {
        if (!menu || this._destroyed) return;
        menu.removeAll();
        const s = this._btn.summary;
        add_menu_item(menu, s.title, null, false);
        if (s.sock_up) {
            if (s.containers.length === 0) add_menu_item(menu, 'No containers found', null, false);
            for (const c of s.containers) {
                const sub = new PopupMenu.PopupSubMenuMenuItem(`${c.running ? '●' : '○'} ${c.name} (${c.state})`);
                if (c.running) {
                    add_menu_item(sub.menu, 'Stop', () => this._container_action(c.id, 'stop'));
                    add_menu_item(sub.menu, 'Restart', () => this._container_action(c.id, 'restart'));
                } else add_menu_item(sub.menu, 'Start', () => this._container_action(c.id, 'start'));
                menu.addMenuItem(sub);
            }
            add_menu_item(menu, 'Refresh Containers', () => this._poll(this._btn.cancel));
        } else {
            menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            add_menu_item(menu, 'Start Podman Socket', () => systemd_unit_action_async(
                false, 'podman.socket', 'StartUnit', this._btn.cancel, () => {
                    if (this._btn.cancel && !this._btn.cancel.is_cancelled() && !this._destroyed) {
                        this._btn.schedule_poll(1200, (c) => this._poll(c));
                    }
                }));
        }
        append_tray_menu_items(menu, this._extension, this._settings, 'podman', true);
    }
}
