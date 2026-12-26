// SPDX-License-Identifier: GPL-3.0-or-later
// The Tray panel placement, mouse actions, drawer, and advanced preferences page.

import Adw from 'gi://Adw';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import { MIDDLE_CLICK_ACTIONS, TRAY_POSITIONS } from '../../../core/ui/settings/gsettings.js';
import { make_combo_row, make_spin_row, make_switch_row } from './rows.js';

const TRAY_KEYS = [
    'tray-pos', 'tray-order', 'compact-mode', 'legacy-tray-enabled',
    'middle-click-action', 'scroll-enabled',
    'show-settings-in-menu', 'show-tooltips', 'hidden-apps',
];

function add_panel_group(page, settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Top Bar Placement',
        description: 'Anchor position and spacing for top-bar indicators',
    });
    const pos_labels = [
        'Right Box — Near Quick Settings (Default)',
        'Center Box — Near Clock',
        'Left Box — Near Activities',
    ];
    const [pos_row, pos_combo] = make_combo_row(
        'Top Bar Position', 'Panel box for tray indicators',
        pos_labels, TRAY_POSITIONS.indexOf(settings.tray_pos()),
        (idx) => {
            if (idx >= 0 && idx < TRAY_POSITIONS.length) {
                settings.set_tray_pos(TRAY_POSITIONS[idx]);
            }
        },
    );
    const [cmp_row, cmp_sw] = make_switch_row(
        'Compact Indicator Spacing', 'Tighten horizontal padding between icons',
        settings.compact_mode(), (v) => settings.set_compact_mode(v),
    );
    group.add(pos_row);
    group.add(cmp_row);
    page.add(group);
    return { pos_combo, cmp_sw };
}

function add_actions_group(page, settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Mouse Actions',
        description: 'Middle-click behavior, hover tooltips, and scroll forwarding',
    });
    const mid_labels = [
        'App Default Middle-Click (Default)',
        'Open Context Menu',
        'Disabled (Do Nothing)',
    ];
    const [mid_row, mid_combo] = make_combo_row(
        'Middle-Click Action', 'Action on middle-clicking a tray icon',
        mid_labels, MIDDLE_CLICK_ACTIONS.indexOf(settings.middle_click_action()),
        (idx) => {
            if (idx >= 0 && idx < MIDDLE_CLICK_ACTIONS.length) {
                settings.set_middle_click_action(MIDDLE_CLICK_ACTIONS[idx]);
            }
        },
    );
    const [tip_row, tip_sw] = make_switch_row(
        'Show Hover Tooltips', 'Display app title and status text on hover',
        settings.show_tooltips(), (v) => settings.set_show_tooltips(v),
    );
    const [scr_row, scr_sw] = make_switch_row(
        'Forward Scroll Wheel Events', 'Send scroll deltas to the tray application',
        settings.scroll_enabled(), (v) => settings.set_scroll_enabled(v),
    );
    for (const r of [mid_row, tip_row, scr_row]) group.add(r);
    page.add(group);
    return { mid_combo, tip_sw, scr_sw };
}

function add_hidden_apps_group(page, settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Hidden Apps (Tray Drawer)',
        description: 'Indicators collapsed into the top-bar drawer',
    });
    let rows = [];
    const rebuild_hidden_rows = () => {
        for (const r of rows) group.remove(r);
        rows = [];
        const hidden = settings.hidden_apps();
        if (hidden.length === 0) {
            const empty_row = new Adw.ActionRow({
                title: 'No Hidden Apps',
                subtitle: 'Choose "Hide in Tray Drawer" from any indicator menu',
            });
            group.add(empty_row);
            rows.push(empty_row);
            return;
        }
        for (const app_key of hidden) {
            const row = new Adw.ActionRow({
                title: GLib.markup_escape_text(app_key, -1),
                subtitle: 'Collapsed in tray drawer',
            });
            const restore_btn = new Gtk.Button({
                label: 'Restore', valign: Gtk.Align.CENTER, css_classes: ['pill'],
            });
            restore_btn.connect('clicked', () => settings.set_app_hidden(app_key, false));
            row.add_suffix(restore_btn);
            row.activatable_widget = restore_btn;
            group.add(row);
            rows.push(row);
        }
    };
    rebuild_hidden_rows();
    page.add(group);
    return { rebuild_hidden_rows };
}

function add_advanced_group(page, settings) {
    const group = new Adw.PreferencesGroup();
    const adv_row = new Adw.ExpanderRow({
        title: 'Advanced',
        subtitle: 'Panel ordering, legacy XWayland tray, and menu shortcut',
        expanded: false,
    });
    const [ord_row, ord_spin] = make_spin_row(
        'Top Bar Order Index', 'Placement index inside the chosen box (0–10)',
        settings.tray_order(), 0, 10, 1, (v) => settings.set_tray_order(v),
    );
    const [leg_row, leg_sw] = make_switch_row(
        'Legacy XWayland System Tray', 'Embed legacy X11/XWayland icons via Shell.TrayManager',
        settings.legacy_tray_enabled(), (v) => settings.set_legacy_tray_enabled(v),
    );
    const [men_row, men_sw] = make_switch_row(
        'Show Settings in Tray Menus', 'Append a Tray Preferences item to indicator menus',
        settings.show_settings_in_menu(), (v) => settings.set_show_settings_in_menu(v),
    );
    for (const r of [ord_row, leg_row, men_row]) adv_row.add_row(r);
    group.add(adv_row);
    page.add(group);
    return { ord_spin, leg_sw, men_sw };
}

function add_reset_group(page, settings) {
    const group = new Adw.PreferencesGroup();
    const reset_row = new Adw.ActionRow({
        title: 'Reset to Defaults',
        subtitle: 'Restore all Tray settings to defaults',
    });
    const reset_btn = new Gtk.Button({
        label: 'Reset Defaults', valign: Gtk.Align.CENTER, css_classes: ['destructive-action', 'pill'],
    });
    reset_btn.connect('clicked', () => settings.reset_defaults());
    reset_row.add_suffix(reset_btn);
    reset_row.activatable_widget = reset_btn;
    group.add(reset_row);
    page.add(group);
}

function sync_tray_state(settings, widgets) {
    const p_idx = Math.max(0, TRAY_POSITIONS.indexOf(settings.tray_pos()));
    if (widgets.pos_combo.selected !== p_idx) widgets.pos_combo.selected = p_idx;
    if (widgets.ord_spin.get_value_as_int() !== settings.tray_order()) {
        widgets.ord_spin.set_value(settings.tray_order());
    }
    if (widgets.cmp_sw.active !== settings.compact_mode()) widgets.cmp_sw.active = settings.compact_mode();
    if (widgets.leg_sw.active !== settings.legacy_tray_enabled()) {
        widgets.leg_sw.active = settings.legacy_tray_enabled();
    }
    const m_idx = Math.max(0, MIDDLE_CLICK_ACTIONS.indexOf(settings.middle_click_action()));
    if (widgets.mid_combo.selected !== m_idx) widgets.mid_combo.selected = m_idx;
    if (widgets.tip_sw.active !== settings.show_tooltips()) widgets.tip_sw.active = settings.show_tooltips();
    if (widgets.scr_sw.active !== settings.scroll_enabled()) widgets.scr_sw.active = settings.scroll_enabled();
    if (widgets.men_sw.active !== settings.show_settings_in_menu()) {
        widgets.men_sw.active = settings.show_settings_in_menu();
    }
    widgets.rebuild_hidden_rows();
}

export function build_tray_page(ext_settings, settings, signals) {
    const page = new Adw.PreferencesPage({ title: 'Panel', icon_name: 'preferences-system-symbolic' });
    const widgets = {
        ...add_panel_group(page, settings),
        ...add_actions_group(page, settings),
        ...add_hidden_apps_group(page, settings),
        ...add_advanced_group(page, settings),
    };
    add_reset_group(page, settings);
    const sync_tray = () => sync_tray_state(settings, widgets);
    for (const k of TRAY_KEYS) {
        signals.push([ext_settings, ext_settings.connect(`changed::${k}`, sync_tray)]);
    }
    return page;
}
