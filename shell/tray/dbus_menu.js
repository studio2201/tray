// SPDX-License-Identifier: GPL-3.0-or-later
// Async com.canonical.dbusmenu client coordinating layout fetches and event dispatch.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import { append_loading_menu_item, append_tray_menu_items, populate_menu_children } from './menu_builder.js';

export class DBusMenuClient {
    constructor(bus_name, menu_path, popup_menu, extension, settings, drawer_key = '') {
        Object.assign(this, {
            bus_name, menu_path, popup_menu, extension, settings, drawer_key,
            cancellable: new Gio.Cancellable(), _sub_ids: [], _reload_timer: 0, _last_layout: null,
            _open_submenus: new Set(), _deferred_reload: false, _dirty: true,
            _menu_gen: 0, _layout_gen: 0, _last_revision: -1, _destroyed: false,
        });
        this._handlers = {
            on_activate: (id) => this.send_event(id, 'clicked'),
            on_submenu_state: (id, menu, open, depth) => this._handle_submenu_state(id, menu, open, depth),
        };

        this._subscribe_signals();
        this.rebuild_popup_menu();
    }

    _subscribe_signals() {
        const conn = Gio.DBus.session;
        this._sub_ids.push(
            conn.signal_subscribe(
                this.bus_name, 'com.canonical.dbusmenu', 'LayoutUpdated',
                this.menu_path, null, Gio.DBusSignalFlags.NONE,
                (_c, _s, _o, _i, _sig, params) => this._on_layout_updated(params),
            ),
            conn.signal_subscribe(
                this.bus_name, 'com.canonical.dbusmenu', 'ItemsPropertiesUpdated',
                this.menu_path, null, Gio.DBusSignalFlags.NONE, () => this._schedule_reload(),
            ),
        );
    }

    _on_layout_updated(params) {
        let rev = null;
        try {
            if (params?.n_children?.() >= 1) rev = params.get_child_value(0).deep_unpack();
        } catch (_e) { /* malformed signal: force reload */ }
        if (typeof rev === 'number' && !this._dirty && this._last_revision >= 0 && rev <= this._last_revision) return;
        this._schedule_reload();
    }

    _handle_submenu_state(item_id, sub_menu, is_open, depth = 0) {
        if (is_open) {
            this._open_submenus.add(item_id);
            this.about_to_show(item_id, sub_menu, depth);
        } else {
            this._open_submenus.delete(item_id);
            if (this._deferred_reload && this._open_submenus.size === 0) {
                this._deferred_reload = false;
                this._schedule_reload();
            }
        }
    }

    _schedule_reload() {
        if (!this.cancellable || this.cancellable.is_cancelled()) return;
        if (!this.popup_menu?.isOpen) {
            this._dirty = true;
            return;
        }
        if (this._open_submenus.size > 0) {
            this._deferred_reload = true;
            return;
        }
        if (this._reload_timer !== 0) return;
        this._reload_timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
            this._reload_timer = 0;
            this.request_layout();
            return GLib.SOURCE_REMOVE;
        });
        GLib.Source.set_name_by_id(this._reload_timer, '[tray] dbusmenu-reload');
    }

    about_to_show(item_id = 0, target_menu = null, depth = 0) {
        if (this._destroyed || !this.cancellable || this.cancellable.is_cancelled()) return;
        const gen = this._menu_gen;
        Gio.DBus.session.call(
            this.bus_name, this.menu_path, 'com.canonical.dbusmenu', 'AboutToShow',
            new GLib.Variant('(i)', [item_id]), new GLib.VariantType('(b)'),
            Gio.DBusCallFlags.NO_AUTO_START, 1500, this.cancellable,
            (conn, res) => {
                if (this._destroyed || !this.cancellable || this.cancellable.is_cancelled()) return;
                let need_update = false;
                try {
                    const [upd] = conn.call_finish(res).deep_unpack();
                    need_update = Boolean(upd);
                } catch (err) {
                    if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    console.debug('[tray] DBusMenu AboutToShow failed:', err);
                    need_update = item_id === 0;
                }
                const force_fetch = (item_id === 0 && (this._dirty || !this._last_layout)) ||
                    Boolean(target_menu?._tray_needs_load);
                if (!need_update && !force_fetch) return;
                if (item_id > 0 && target_menu) {
                    if (gen === this._menu_gen && target_menu.box && target_menu._tray_alive !== false) {
                        this.request_submenu_layout(item_id, target_menu, depth);
                    }
                } else {
                    this.request_layout();
                }
            },
        );
    }

    request_submenu_layout(item_id, target_menu, depth = 0) {
        if (this._destroyed || !this.cancellable || this.cancellable.is_cancelled()) return;
        if (!target_menu?.box || target_menu._tray_alive === false) return;
        const gen = this._menu_gen;
        const sub_gen = (target_menu._tray_sub_gen = (target_menu._tray_sub_gen ?? 0) + 1);
        Gio.DBus.session.call(
            this.bus_name, this.menu_path, 'com.canonical.dbusmenu', 'GetLayout',
            new GLib.Variant('(iias)', [item_id, 2, []]), new GLib.VariantType('(u(ia{sv}av))'),
            Gio.DBusCallFlags.NO_AUTO_START, 2500, this.cancellable,
            (conn, res) => {
                if (!this.cancellable || this.cancellable.is_cancelled()) return;
                if (gen !== this._menu_gen || this._destroyed || target_menu._tray_alive === false) return;
                if (!target_menu?.box || sub_gen !== target_menu._tray_sub_gen) return;
                try {
                    const [, sub_layout] = conn.call_finish(res).unpack();
                    const [, , sub_children_v] = sub_layout.unpack();
                    target_menu._tray_needs_load = false;
                    target_menu._tray_sub_gen += 1;
                    target_menu.removeAll();
                    populate_menu_children(target_menu, sub_children_v.unpack(), 0, depth + 1, this._handlers);
                } catch (err) {
                    if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    console.warn('[tray] DBusMenu submenu GetLayout failed:', err);
                }
            },
        );
    }

    request_layout() {
        if (this._destroyed || !this.cancellable || this.cancellable.is_cancelled()) return;
        if (this._reload_timer !== 0) {
            GLib.Source.remove(this._reload_timer);
            this._reload_timer = 0;
        }
        if (this._open_submenus.size > 0) {
            this._deferred_reload = true;
            return;
        }
        this._dirty = false;
        const gen = (this._layout_gen += 1);
        Gio.DBus.session.call(
            this.bus_name, this.menu_path, 'com.canonical.dbusmenu', 'GetLayout',
            new GLib.Variant('(iias)', [0, -1, []]), new GLib.VariantType('(u(ia{sv}av))'),
            Gio.DBusCallFlags.NO_AUTO_START, 2500, this.cancellable,
            (conn, res) => {
                if (this._destroyed || !this.cancellable || this.cancellable.is_cancelled()) return;
                if (this._open_submenus.size > 0) {
                    this._deferred_reload = true;
                    return;
                }
                if (gen !== this._layout_gen) return;
                try {
                    const [rev_v, root_layout] = conn.call_finish(res).unpack();
                    const rev = rev_v?.deep_unpack?.();
                    if (typeof rev === 'number') this._last_revision = rev;
                    this._last_layout = root_layout;
                    this.rebuild_popup_menu();
                } catch (err) {
                    if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    console.warn('[tray] DBusMenu GetLayout failed:', err);
                    if (!this._last_layout) {
                        this._dirty = true;
                        this.rebuild_popup_menu();
                    }
                }
            },
        );
    }

    send_event(item_id, event_id = 'clicked') {
        if (this._destroyed || !this.cancellable || this.cancellable.is_cancelled()) return;
        const ts = Math.floor(GLib.get_monotonic_time() / 1000) >>> 0;
        Gio.DBus.session.call(
            this.bus_name, this.menu_path, 'com.canonical.dbusmenu', 'Event',
            new GLib.Variant('(isvu)', [item_id, event_id, new GLib.Variant('i', 0), ts]),
            null, Gio.DBusCallFlags.NO_AUTO_START, 1500, this.cancellable,
            (conn, res) => {
                if (this._destroyed || this.cancellable?.is_cancelled()) return;
                try {
                    conn.call_finish(res);
                } catch (err) {
                    if (err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)) return;
                    console.warn('[tray] DBusMenu Event failed:', err);
                }
            },
        );
    }

    rebuild_popup_menu() {
        if (!this.popup_menu || this._destroyed) return;
        this._menu_gen += 1;
        this.popup_menu.removeAll();
        let count = 0;

        if (this._last_layout) {
            try {
                const [, , root_children_var] = this._last_layout.unpack();
                count = populate_menu_children(this.popup_menu, root_children_var.unpack(), 0, 0, this._handlers);
            } catch (err) {
                console.warn('[tray] DBusMenu layout unpack failed:', err);
            }
        } else if (this._dirty) {
            append_loading_menu_item(this.popup_menu);
            count = 1;
        }

        append_tray_menu_items(this.popup_menu, this.extension, this.settings, this.drawer_key, count > 0);
    }

    destroy() {
        this._destroyed = true;
        this._menu_gen += 1;
        this._layout_gen += 1;
        if (this._reload_timer !== 0) {
            GLib.Source.remove(this._reload_timer);
            this._reload_timer = 0;
        }
        if (this.cancellable) {
            this.cancellable.cancel();
            this.cancellable = null;
        }
        for (const id of this._sub_ids) {
            try {
                Gio.DBus.session.signal_unsubscribe(id);
            } catch (_e) {
                /* signal subscription already removed during bus teardown */
            }
        }
        this._sub_ids.length = 0;
        this._open_submenus.clear();
        this._last_layout = this._handlers = this.popup_menu = this.extension = this.settings = null;
    }
}
