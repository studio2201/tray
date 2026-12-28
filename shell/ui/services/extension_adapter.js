// SPDX-License-Identifier: GPL-3.0-or-later
// Generic adapter for adopting external panel extension icons into the Tray layout and drawer.

import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {
    build_icon_inline_style, compute_effective_icon_size, compute_icon_opacity, compute_icon_visibility,
} from '../../../core/ui/icon_style.js';
import { apply_icon_effects, set_drawer_actor_visible } from '../../tray/icon_resolver.js';
import { disconnect_signal } from '../../tray/menu_builder.js';
import { place_panel_container } from '../tray_drawer.js';

export class PanelExtensionTrayAdapter {
    constructor(settings, _extension, opts, extras = {}) {
        Object.assign(this, {
            _settings: settings, _opts: opts, _drawer: extras.drawer ?? null,
            _on_state_changed: extras.on_state_changed ?? null, _on_attached: extras.on_attached ?? null,
            _btn: null, _drawer_sep: null, _drawer_item: null,
            _fx_state: { desat: null, bc: null }, _btn_destroy_id: 0, _sep_destroy_id: 0, _item_destroy_id: 0,
            _box_add_id: 0, _attach_idle_id: 0, _destroyed: false, _btn_destroyed: false,
        });
    }

    get active() { return Boolean(this._btn && !this._btn_destroyed && !this._destroyed); }
    get container() { return this._btn?.container ?? null; }
    get button_actor() { return this._btn; }
    get_drawer_key() { return this._opts.drawer_key; }
    sync_icon_size() { this.apply_visual_style(); }
    get_drawer_item() {
        const k = this._opts.drawer_key;
        return { status: 'Active', drawer_key: k, id: k, title: this._opts.title, bus_name: '' };
    }
    _drawer_label() {
        return this._settings?.is_app_hidden(this._opts.drawer_key) ? 'Show on Top Bar' : 'Hide in Tray Drawer';
    }
    _cancel_attach_idle() {
        if (this._attach_idle_id !== 0) { GLib.Source.remove(this._attach_idle_id); this._attach_idle_id = 0; }
    }
    should_be_visible() {
        if (!this._btn || this._destroyed || !this._settings) return false;
        return compute_icon_visibility('Active', this._opts.drawer_key,
            this._settings.hidden_apps(), Boolean(this._drawer?.expanded));
    }
    sync_enabled() {
        if (this._destroyed || !this._settings) return;
        if (!this._opts.is_enabled(this._settings)) {
            this._cancel_attach_idle();
            disconnect_signal(Main.panel._rightBox, this._box_add_id);
            this._box_add_id = 0;
            this._detach(false);
            return;
        }
        const rbox = Main.panel._rightBox;
        if (rbox && !this._box_add_id) {
            this._box_add_id = rbox.connect('child-added', () => {
                if (this._destroyed || this._btn || this._attach_idle_id
                    || !Main.panel.statusArea?.[this._opts.area_id]) return;
                this._attach_idle_id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                    this._attach_idle_id = 0;
                    if (!this._destroyed && this._settings && this._opts.is_enabled(this._settings) && this._try_attach()) {
                        this._on_attached?.();
                    }
                    return GLib.SOURCE_REMOVE;
                });
                GLib.Source.set_name_by_id(this._attach_idle_id, `[tray] ${this._opts.drawer_key}-attach`);
            });
        }
        this._try_attach();
    }
    _try_attach() {
        const btn = Main.panel.statusArea?.[this._opts.area_id];
        if (!btn || btn === this._btn || this._destroyed) return false;
        this._btn = btn;
        this._btn_destroyed = false;
        btn.get_drawer_key = () => this._opts.drawer_key;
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
            const k = this._opts.drawer_key;
            this._settings?.set_app_hidden(k, !this._settings.is_app_hidden(k));
        });
        btn.menu?.addMenuItem(this._drawer_sep);
        btn.menu?.addMenuItem(this._drawer_item);
        this._btn_destroy_id = btn.connect('destroy', () => this._detach(true));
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
        const btn = this._btn;
        if (!btn) return;
        disconnect_signal(btn, this._btn_destroy_id);
        this._btn_destroy_id = 0;
        this._btn = null;
        this._btn_destroyed = Boolean(btn_destroyed);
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
        const prev = Boolean(this._btn.visible);
        set_drawer_actor_visible(this._btn, next);
        if (prev !== next) this._on_state_changed?.();
    }
    apply_visual_style() {
        if (!this.active || !this._settings) return;
        const btn = this._btn;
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

export class TileTrayAdapter extends PanelExtensionTrayAdapter {
    constructor(settings, extension, extras = {}) {
        super(settings, extension, {
            area_id: 'tile',
            drawer_key: 'tile',
            title: 'Tile Auto-Tiler',
            is_enabled: (s) => s.show_tile_in_tray(),
        }, extras);
    }
}

export class AgentTrayAdapter extends PanelExtensionTrayAdapter {
    constructor(settings, extension, extras = {}) {
        super(settings, extension, {
            area_id: 'agent@studio2201.github.io',
            drawer_key: 'agent',
            title: 'OODA Agent',
            is_enabled: (s) => s.show_agent_in_tray(),
        }, extras);
    }
}
