// SPDX-License-Identifier: GPL-3.0-or-later
// Optional Podman containers top-bar indicator using async libpod UNIX socket REST calls.

import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import { parse_podman_containers } from '../../../core/tray/service_parsers.js';
import {
    build_icon_inline_style, compute_effective_icon_size, compute_icon_opacity, compute_icon_visibility,
} from '../../../core/ui/icon_style.js';
import { apply_icon_effects, set_drawer_actor_visible } from '../../tray/icon_resolver.js';
import { append_tray_menu_items, disconnect_signal } from '../../tray/menu_builder.js';
import { place_panel_container } from '../tray_drawer.js';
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

export class TileTrayAdapter {
    constructor(settings, _extension, extras = {}) {
        Object.assign(this, {
            _settings: settings, _drawer: extras.drawer ?? null, _on_state_changed: extras.on_state_changed ?? null,
            _on_attached: extras.on_attached ?? null, _tile_btn: null, _drawer_sep: null, _drawer_item: null,
            _fx_state: { desat: null, bc: null }, _tile_destroy_id: 0, _sep_destroy_id: 0, _item_destroy_id: 0,
            _box_add_id: 0, _attach_idle_id: 0, _destroyed: false, _tile_destroyed: false,
        });
    }

    get active() { return Boolean(this._tile_btn && !this._tile_destroyed && !this._destroyed); }
    get container() { return this._tile_btn?.container ?? null; }
    get button_actor() { return this._tile_btn; }
    get_drawer_key() { return 'tile'; }
    sync_icon_size() { this.apply_visual_style(); }
    get_drawer_item() {
        return { status: 'Active', drawer_key: 'tile', id: 'tile', title: 'Tile Auto-Tiler', bus_name: '' };
    }
    _drawer_label() {
        return this._settings?.is_app_hidden('tile') ? 'Show on Top Bar' : 'Hide in Tray Drawer';
    }
    _cancel_attach_idle() {
        if (this._attach_idle_id !== 0) { GLib.Source.remove(this._attach_idle_id); this._attach_idle_id = 0; }
    }
    should_be_visible() {
        if (!this._tile_btn || this._destroyed || !this._settings) return false;
        return compute_icon_visibility('Active', 'tile',
            this._settings.hidden_apps(), Boolean(this._drawer?.expanded));
    }
    sync_enabled() {
        if (this._destroyed || !this._settings) return;
        if (!this._settings.show_tile_in_tray()) {
            this._cancel_attach_idle();
            disconnect_signal(Main.panel._rightBox, this._box_add_id);
            this._box_add_id = 0;
            this._detach(false);
            return;
        }
        const rbox = Main.panel._rightBox;
        if (rbox && !this._box_add_id) {
            this._box_add_id = rbox.connect('child-added', () => {
                if (this._destroyed || this._tile_btn || this._attach_idle_id || !Main.panel.statusArea?.tile) return;
                this._attach_idle_id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._attach_idle_id = 0;
                    if (!this._destroyed && this._settings?.show_tile_in_tray() && this._try_attach()) {
                        this._on_attached?.();
                    }
                    return GLib.SOURCE_REMOVE;
                });
                GLib.Source.set_name_by_id(this._attach_idle_id, '[tray] tile-attach');
            });
        }
        this._try_attach();
    }
    _try_attach() {
        const btn = Main.panel.statusArea?.tile;
        if (!btn || btn === this._tile_btn || this._destroyed) return false;
        this._tile_btn = btn;
        this._tile_destroyed = false;
        btn.get_drawer_key = () => 'tile';
        btn.should_be_visible = () => this.should_be_visible();
        this._drawer_sep = new PopupMenu.PopupSeparatorMenuItem();
        this._drawer_item = new PopupMenu.PopupMenuItem(this._drawer_label());
        this._sep_destroy_id = this._drawer_sep.connect('destroy', () => {
            this._drawer_sep = null; this._sep_destroy_id = 0;
        });
        this._item_destroy_id = this._drawer_item.connect('destroy', () => {
            this._drawer_item = null; this._item_destroy_id = 0;
        });
        this._drawer_item.connect('activate', () => {
            this._settings?.set_app_hidden('tile', !this._settings.is_app_hidden('tile'));
        });
        btn.menu?.addMenuItem(this._drawer_sep);
        btn.menu?.addMenuItem(this._drawer_item);
        this._tile_destroy_id = btn.connect('destroy', () => this._detach(true));
        this.apply_visual_style();
        this.sync_visibility();
        return true;
    }
    _restore_button(btn) {
        disconnect_signal(this._drawer_sep, this._sep_destroy_id);
        disconnect_signal(this._drawer_item, this._item_destroy_id);
        this._sep_destroy_id = this._item_destroy_id = 0;
        this._drawer_item?.destroy();
        this._drawer_sep?.destroy();
        delete btn.get_drawer_key;
        delete btn.should_be_visible;
        btn.remove_style_class_name('tray-indicator-compact');
        if (btn.icon) {
            if (this._fx_state.desat) btn.icon.remove_effect_by_name('tray-desaturate');
            if (this._fx_state.bc) btn.icon.remove_effect_by_name('tray-bc');
            Object.assign(btn.icon, { icon_size: -1, style: '', opacity: 255 });
        }
        set_drawer_actor_visible(btn, true);
        place_panel_container(Main.panel._rightBox, btn.container, 0);
    }
    _detach(btn_destroyed) {
        this._cancel_attach_idle();
        const btn = this._tile_btn;
        if (!btn) return;
        disconnect_signal(btn, this._tile_destroy_id);
        this._tile_destroy_id = 0;
        this._tile_btn = null;
        this._tile_destroyed = Boolean(btn_destroyed);
        if (!btn_destroyed) { this._drawer?.stop_animation(true); this._restore_button(btn); }
        else {
            disconnect_signal(this._drawer_sep, this._sep_destroy_id);
            disconnect_signal(this._drawer_item, this._item_destroy_id);
            this._sep_destroy_id = this._item_destroy_id = 0;
        }
        this._drawer_sep = this._drawer_item = null;
        this._fx_state = { desat: null, bc: null };
        this._on_state_changed?.();
    }
    sync_visibility() {
        if (!this.active) return;
        if (this._drawer_item?.label) this._drawer_item.label.text = this._drawer_label();
        if (this._drawer?.animating) return;
        const next = this.should_be_visible();
        const prev = Boolean(this._tile_btn.visible);
        set_drawer_actor_visible(this._tile_btn, next);
        if (prev !== next) this._on_state_changed?.();
    }
    apply_visual_style() {
        if (!this.active || !this._settings) return;
        const btn = this._tile_btn;
        if (this._settings.compact_mode()) btn.add_style_class_name('tray-indicator-compact');
        else btn.remove_style_class_name('tray-indicator-compact');
        if (!btn.icon) return;
        const raw_sz = this._settings.icon_size();
        const next_sz = raw_sz > 0 ? compute_effective_icon_size(raw_sz) : -1;
        if (btn.icon.icon_size !== next_sz) btn.icon.icon_size = next_sz;
        const next_style = build_icon_inline_style(raw_sz);
        if ((btn.icon.style || '') !== next_style) btn.icon.style = next_style;
        const next_op = compute_icon_opacity(this._settings.icon_opacity());
        if (btn.icon.opacity !== next_op) btn.icon.opacity = next_op;
        apply_icon_effects(btn.icon, this._fx_state, this._settings);
    }
    destroy() {
        if (this._destroyed) return;
        this._destroyed = true; this._cancel_attach_idle();
        disconnect_signal(Main.panel._rightBox, this._box_add_id); this._box_add_id = 0;
        this._detach(false);
        this._settings = this._drawer = this._on_state_changed = this._on_attached = null;
    }
}
