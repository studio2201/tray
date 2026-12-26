// SPDX-License-Identifier: GPL-3.0-or-later
// Optional native Syncthing top-bar indicator with async Soup polling and systemd controls.
import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Graphene from 'gi://Graphene';
import Soup from 'gi://Soup';
import * as stc from '../../../core/tray/syncthing_client.js';
import { disconnect_signal, launch_uri_async, populate_syncthing_menu } from '../../tray/menu_builder.js';
import { ServiceButton, systemd_unit_action_async } from './service_base.js';
import { WrappedIndicator } from './systemd_caffeine.js';
const DECODER = new TextDecoder('utf-8');
function read_text_async(path, cancel) {
    return new Promise((resolve) => Gio.File.new_for_path(path).load_contents_async(cancel, (file, res) => {
        if (cancel.is_cancelled()) return resolve(null);
        try {
            const [ok, bytes] = file.load_contents_finish(res);
            return resolve(ok && bytes ? DECODER.decode(bytes) : null);
        } catch (_err) {
            return resolve(null);
        }
    }));
}
export class SyncthingIndicator extends WrappedIndicator {
    constructor(settings, extension, extras = {}) {
        super(settings, extension);
        this._session = this._config = this._prev_total_bytes = null;
        this._spinning = this._want_spin = this._paused = false;
        this._poll_gen = 0;
        this._icon_sigs = [];
        this._btn = new ServiceButton(settings, extension, {
            drawer_key: 'syncthing',
            area_id: 'tray-syncthing',
            title: 'Syncthing',
            icon_file: 'tray-syncthing-symbolic.svg',
            fallback_icon: 'emblem-synchronizing-symbolic',
            default_summary: stc.summarize_syncthing_state(false, null, null, []),
            is_enabled: (s) => s.show_syncthing_indicator(),
            on_init: () => {
                this._session = new Soup.Session({ timeout: 5 });
                const icon = this._btn.icon_actor;
                if (icon) {
                    this._icon_sigs = [
                        [icon, icon.connect('notify::mapped', () => this._update_spin_transition())],
                        [icon, icon.connect('notify::visible', () => this._update_spin_transition())],
                    ];
                }
                this._load_config_and_poll();
            },
            on_teardown: () => {
                this._poll_gen += 1;
                for (const [obj, sid] of this._icon_sigs) disconnect_signal(obj, sid);
                this._icon_sigs = [];
                this._stop_spin_now();
                this._session?.abort();
                this._session = this._config = null;
            },
            on_visibility_changed: (vis) => {
                this._update_spin_transition();
                if (vis) this._poll_now();
            },
            on_middle_click: () => (this._config?.base_url ? launch_uri_async(this._config.base_url, this._btn.cancel) : null),
            on_menu_open: (menu, opened) => {
                this._rebuild_menu(menu);
                if (opened) this._poll_now();
            },
        }, extras);
    }
    _poll_now() {
        const cancel = this._btn.cancel;
        if (!cancel || cancel.is_cancelled() || this._destroyed || !this._btn.active) return;
        if (!this._config || this._btn.summary.state === 'offline') this._load_config_and_poll();
        else this._poll_rest(cancel);
    }
    _schedule_poll(delay_ms) {
        this._btn.schedule_poll(delay_ms, () => this._poll_now());
    }
    async _load_config_and_poll() {
        const cancel = this._btn.cancel;
        if (!cancel || cancel.is_cancelled() || this._destroyed || !this._btn.active) return;
        this._btn.cancel_poll();
        const gen = (this._poll_gen += 1);
        let text = null;
        for (const base of [GLib.get_user_state_dir(), GLib.get_user_config_dir()]) {
            text = await read_text_async(GLib.build_filenamev([base, 'syncthing', 'config.xml']), cancel);
            if (text || gen !== this._poll_gen || cancel.is_cancelled() || this._destroyed) break;
        }
        if (gen !== this._poll_gen || cancel.is_cancelled() || this._destroyed || !this._btn.active) return;
        const cfg = stc.parse_syncthing_config(text);
        if (!cfg || !cfg.enabled) {
            this._stop_spin_now();
            this._config = null;
            this._btn.set_summary(stc.summarize_syncthing_state(false, null, null, []));
            this._schedule_poll(this._btn.is_hidden ? 60000 : 30000);
            return;
        }
        this._config = cfg;
        await this._poll_rest(cancel, gen);
    }
    _soup_json(method, path, cancel) {
        return new Promise((resolve) => {
            if (!this._session || !this._config || !cancel || cancel.is_cancelled() || this._destroyed) {
                return resolve(null);
            }
            const msg = Soup.Message.new(method, stc.build_syncthing_url(this._config, path));
            if (!msg) return resolve(null);
            msg.get_request_headers().append('X-API-Key', this._config.api_key);
            const cid = this._config.tls && this._config.is_loopback
                ? msg.connect('accept-certificate', (_m, cert, _errors) => this._accept_cert(cert))
                : 0;
            return this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancel, (sess, res) => {
                if (cid) disconnect_signal(msg, cid);
                if (cancel.is_cancelled() || this._destroyed) return resolve(null);
                try {
                    const bytes = sess.send_and_read_finish(res);
                    const st = msg.get_status();
                    if (st < 200 || st >= 300 || !bytes) return resolve(null);
                    return resolve(JSON.parse((DECODER.decode(bytes.get_data()) || '').trim() || '{}'));
                } catch (_err) {
                    return resolve(null);
                }
            });
        });
    }
    _accept_cert(cert) {
        if (this._destroyed || !this._settings) return false;
        try {
            const fp = GLib.compute_checksum_for_data(GLib.ChecksumType.SHA256, cert.certificate);
            const pinned = this._settings.syncthing_cert_pin();
            if (pinned) return pinned === fp;
            this._settings.set_syncthing_cert_pin(fp);
            console.warn('[tray] Pinned Syncthing API certificate (trust-on-first-use):', fp);
            return true;
        } catch (err) {
            console.warn('[tray] Could not evaluate Syncthing certificate, rejecting:', err);
            return false;
        }
    }
    _stop_spin_now() {
        this._spinning = this._want_spin = false;
        this._prev_total_bytes = null;
        const icon = this._btn?.icon_actor;
        if (!icon) return;
        icon.remove_transition('tray-sync-spin');
        icon.remove_transition('tray-sync-settle');
        icon.rotation_angle_z = 0;
    }
    _sync_spin_animation(spinning) {
        this._want_spin = Boolean(spinning);
        this._update_spin_transition();
    }
    _update_spin_transition() {
        const icon = this._btn?.icon_actor;
        if (!icon || this._destroyed || !this._btn.active) return;
        const can_spin = Boolean(this._want_spin && icon.mapped && icon.visible);
        if (can_spin) {
            if (this._spinning) return;
            this._spinning = true;
            icon.pivot_point = new Graphene.Point({ x: 0.5, y: 0.5 });
            icon.remove_transition('tray-sync-settle');
            icon.remove_transition('tray-sync-spin');
            const tr = new Clutter.PropertyTransition({
                property_name: 'rotation-angle-z', duration: 1600, repeat_count: -1,
                progress_mode: Clutter.AnimationMode.LINEAR,
            });
            tr.set_from(0);
            tr.set_to(360);
            icon.add_transition('tray-sync-spin', tr);
            return;
        }
        if (!this._spinning) return;
        this._spinning = false;
        const cur = ((icon.rotation_angle_z % 360) + 360) % 360;
        icon.remove_transition('tray-sync-spin');
        icon.remove_transition('tray-sync-settle');
        if (!icon.mapped || !icon.visible || cur < 1 || cur > 359) {
            icon.rotation_angle_z = 0;
            return;
        }
        const dur = Math.max(200, Math.round(((360 - cur) / 360) * 650));
        const settle = new Clutter.PropertyTransition({
            property_name: 'rotation-angle-z', duration: dur, progress_mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
        settle.set_from(cur);
        settle.set_to(360);
        settle.connect('completed', () => {
            if (!this._destroyed && !this._spinning && this._btn?.icon_actor === icon) icon.rotation_angle_z = 0;
        });
        icon.add_transition('tray-sync-settle', settle);
    }
    async _poll_rest(cancel, prev_gen = null) {
        if (!cancel || cancel.is_cancelled() || this._destroyed || !this._btn.active || !this._config) return;
        if (prev_gen === null) this._btn.cancel_poll();
        const gen = prev_gen ?? (this._poll_gen += 1);
        const [conn, err, comp] = await Promise.all([
            this._soup_json('GET', '/rest/system/connections', cancel),
            this._soup_json('GET', '/rest/system/error', cancel),
            this._soup_json('GET', '/rest/db/completion', cancel),
        ]);
        if (gen !== this._poll_gen || cancel.is_cancelled() || this._destroyed || !this._btn.active) return;
        const online = conn !== null;
        const devs = Object.values(conn?.connections || {});
        if (online && devs.length > 0) this._paused = devs.every((d) => Boolean(d?.paused));
        const tot = online ? stc.extract_syncthing_total_bytes(conn) : null;
        const xfer = this._prev_total_bytes !== null && tot !== null && (tot - this._prev_total_bytes) >= 2048;
        this._prev_total_bytes = online ? tot : null;
        const sum = stc.summarize_syncthing_state(online, conn, err, this._config?.folders, comp, xfer);
        this._btn.set_summary(sum);
        this._sync_spin_animation(Boolean(sum.syncing));
        const delay = this._btn.is_hidden ? 60000 : (sum.syncing ? 3000 : (online ? 10000 : 30000));
        this._schedule_poll(delay);
    }
    _rebuild_menu(menu) {
        if (!menu || this._destroyed) return;
        populate_syncthing_menu(menu, this._btn.summary, this._config, {
            extension: this._extension,
            settings: this._settings,
            drawer_key: 'syncthing',
            on_open_folder: (raw) => {
                const p = stc.expand_home_path(raw, GLib.get_home_dir());
                if (p) launch_uri_async(Gio.File.new_for_path(p).get_uri(), this._btn.cancel);
            },
            on_open_ui: () => launch_uri_async(this._config?.base_url, this._btn.cancel),
            paused: this._paused,
            on_rescan: () => this._soup_json('POST', '/rest/db/scan', this._btn.cancel).then((ok) => {
                if (ok !== null && !this._destroyed && !this._btn.cancel?.is_cancelled()) this._schedule_poll(1200);
            }),
            on_toggle_pause: () => {
                const next = !this._paused;
                this._soup_json('POST', next ? '/rest/system/pause' : '/rest/system/resume', this._btn.cancel)
                    .then((ok) => {
                        if (ok === null || this._destroyed || this._btn.cancel?.is_cancelled()) return;
                        this._paused = next;
                        this._schedule_poll(1000);
                    });
            },
            on_systemd: (op) => systemd_unit_action_async(false, 'syncthing.service', op, this._btn.cancel, () => {
                if (this._btn.cancel && !this._btn.cancel.is_cancelled() && !this._destroyed) {
                    this._schedule_poll(1200);
                }
            }),
            on_reset_cert: () => {
                this._settings?.set_syncthing_cert_pin('');
                this._schedule_poll(200);
            },
        });
    }
}
