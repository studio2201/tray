// SPDX-License-Identifier: GPL-3.0-or-later
// The Tray icon sizing, opacity, color effects, and attention accent preferences page.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gtk from 'gi://Gtk';

import { opacity_pct_to_uint, opacity_uint_to_pct } from '../../../core/ui/icon_style.js';
import { format_rgba, parse_rgba, sync_color_across_suite } from './color.js';
import { BORDER_PRESETS } from './prefs_pages.js';
import { make_combo_row, make_spin_row } from './rows.js';

const ICON_KEYS = ['icon-size', 'icon-opacity', 'icon-saturation', 'icon-brightness',
    'icon-contrast', 'attention-color-rgba', 'show-attention-badge'];

function preset_index(color) {
    return BORDER_PRESETS.findIndex(([, c]) => format_rgba(parse_rgba(c)) === color);
}

function add_appearance_group(page, settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Icon Sizing &amp; Opacity',
        description: 'Indicator size, opacity, and shader effects',
    });
    const [sz_row, sz_spin] = make_spin_row(
        'Icon Size Override (px, 0 = Auto)', '0 for automatic scaling, or 16–48 px fixed size',
        settings.icon_size(), 0, 48, 2, (v) => {
            const cur = settings.icon_size();
            let next = v;
            if (v > 0 && v < 16) next = cur >= 16 ? 0 : 16;
            if (sz_spin.get_value_as_int() !== next) sz_spin.set_value(next);
            settings.set_icon_size(next);
        },
    );
    const [op_row, op_spin] = make_spin_row(
        'Icon Opacity (%)', 'Top-bar indicator opacity (25%–100%)',
        opacity_uint_to_pct(settings.icon_opacity()), 25, 100, 5,
        (v) => settings.set_icon_opacity(opacity_pct_to_uint(v)),
    );
    const fx_row = new Adw.ExpanderRow({
        title: 'Color Effects (Advanced)',
        subtitle: 'Desaturation, brightness, and contrast shaders',
        expanded: false,
    });
    const [sat_row, sat_spin] = make_spin_row(
        'Desaturation (%)', '0% full color; 100% monochrome',
        Math.round(settings.icon_saturation() * 100), 0, 100, 5, (v) => settings.set_icon_saturation(v / 100),
    );
    const [bri_row, bri_spin] = make_spin_row(
        'Brightness (%)', 'Shift brightness (-100% to +100%)',
        Math.round(settings.icon_brightness() * 100), -100, 100, 5, (v) => settings.set_icon_brightness(v / 100),
    );
    const [con_row, con_spin] = make_spin_row(
        'Contrast (%)', 'Shift contrast (-100% to +100%)',
        Math.round(settings.icon_contrast() * 100), -100, 100, 5, (v) => settings.set_icon_contrast(v / 100),
    );
    for (const r of [sat_row, bri_row, con_row]) fx_row.add_row(r);
    for (const r of [sz_row, op_row, fx_row]) group.add(r);
    page.add(group);
    return { sz_spin, op_spin, sat_spin, bri_spin, con_spin };
}

function add_color_group(page, settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Attention &amp; Suite Color',
        description: 'Accent badge and NeedsAttention indicator styling',
    });
    const init_badge = settings.show_attention_badge();
    const attn_row = new Adw.ExpanderRow({
        title: 'Attention Badge &amp; Color',
        subtitle: 'Show accent dot badge and color NeedsAttention indicators',
        show_enable_switch: true,
        enable_expansion: init_badge,
        expanded: init_badge,
    });
    attn_row.connect('notify::enable-expansion', () => {
        const active = attn_row.enable_expansion;
        settings.set_show_attention_badge(active);
        if (!active && attn_row.expanded) attn_row.expanded = false;
    });

    const color_row = new Adw.ActionRow({
        title: 'Attention Color',
        subtitle: 'Accent RGBA color for NeedsAttention indicators',
    });
    const init_rgba = new Gdk.RGBA();
    if (!init_rgba.parse(settings.attention_color_rgba())) init_rgba.parse('rgb(255,0,0)');
    const color_btn = new Gtk.ColorDialogButton({
        dialog: new Gtk.ColorDialog({ with_alpha: true }), rgba: init_rgba, valign: Gtk.Align.CENTER,
    });
    color_row.add_suffix(color_btn);
    color_row.activatable_widget = color_btn;

    const sync_row = new Adw.ActionRow({
        title: 'Sync Color Across Suite',
        subtitle: 'Apply this accent color to installed Studio 2201 extensions',
    });
    const sync_btn = new Gtk.Button({ label: 'Sync Suite Color', valign: Gtk.Align.CENTER, css_classes: ['pill'] });
    color_btn.connect('notify::rgba', () => {
        const picked = color_btn.get_rgba();
        if (picked) settings.set_attention_color_rgba(picked.to_string());
        sync_btn.set_label('Sync Suite Color');
    });

    const preset_labels = [...BORDER_PRESETS.map(([label]) => label), 'Custom Color'];
    const init_idx = preset_index(settings.attention_color_rgba());
    const [preset_row, preset_combo] = make_combo_row(
        'Quick Color Presets', 'Presets matching the Studio 2201 suite',
        preset_labels, init_idx >= 0 ? init_idx : BORDER_PRESETS.length,
        (idx) => {
            if (idx >= 0 && idx < BORDER_PRESETS.length) {
                const css_color = BORDER_PRESETS[idx][1];
                const next_rgba = new Gdk.RGBA();
                settings.set_attention_color_rgba(css_color);
                if (next_rgba.parse(css_color)) color_btn.set_rgba(next_rgba);
                sync_btn.set_label('Sync Suite Color');
            }
        },
    );
    sync_btn.connect('clicked', () => {
        const count = sync_color_across_suite(settings.attention_color_rgba());
        sync_btn.set_label(`Synced (${count})`);
    });
    sync_row.add_suffix(sync_btn);
    sync_row.activatable_widget = sync_btn;
    for (const r of [color_row, preset_row, sync_row]) attn_row.add_row(r);
    group.add(attn_row);
    page.add(group);
    return { attn_row, color_btn, preset_combo };
}

function sync_icons_state(settings, widgets) {
    if (widgets.sz_spin.get_value_as_int() !== settings.icon_size()) {
        widgets.sz_spin.set_value(settings.icon_size());
    }
    const op_pct = opacity_uint_to_pct(settings.icon_opacity());
    if (widgets.op_spin.get_value_as_int() !== op_pct) widgets.op_spin.set_value(op_pct);
    const sat_pct = Math.round(settings.icon_saturation() * 100);
    if (widgets.sat_spin.get_value_as_int() !== sat_pct) widgets.sat_spin.set_value(sat_pct);
    const bri_pct = Math.round(settings.icon_brightness() * 100);
    if (widgets.bri_spin.get_value_as_int() !== bri_pct) widgets.bri_spin.set_value(bri_pct);
    const con_pct = Math.round(settings.icon_contrast() * 100);
    if (widgets.con_spin.get_value_as_int() !== con_pct) widgets.con_spin.set_value(con_pct);
    const badge_on = settings.show_attention_badge();
    if (widgets.attn_row.enable_expansion !== badge_on) widgets.attn_row.enable_expansion = badge_on;
    if (!badge_on && widgets.attn_row.expanded) widgets.attn_row.expanded = false;
    const next_color = settings.attention_color_rgba();
    const next_rgba = new Gdk.RGBA();
    if (next_rgba.parse(next_color) && !widgets.color_btn.get_rgba().equal(next_rgba)) {
        widgets.color_btn.set_rgba(next_rgba);
    }
    const next_idx = preset_index(next_color);
    const target_idx = next_idx >= 0 ? next_idx : BORDER_PRESETS.length;
    if (widgets.preset_combo.selected !== target_idx) widgets.preset_combo.selected = target_idx;
}

export function build_icons_page(ext_settings, settings, signals) {
    const page = new Adw.PreferencesPage({ title: 'Icons', icon_name: 'applications-graphics-symbolic' });
    const widgets = {
        ...add_appearance_group(page, settings),
        ...add_color_group(page, settings),
    };
    const sync_fx = () => sync_icons_state(settings, widgets);
    for (const k of ICON_KEYS) {
        signals.push([ext_settings, ext_settings.connect(`changed::${k}`, sync_fx)]);
    }
    return page;
}
