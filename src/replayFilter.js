// SPDX-FileCopyrightText: 2026 Bryce Mecum
//
// SPDX-License-Identifier: GPL-2.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Tp from 'gi://TelepathyGLib';
import Tracker from 'gi://Tracker';

import * as Utils from './utils.js';

Gio._promisify(Tp.TextChannel.prototype, 'ack_messages_async');
Gio._promisify(Tracker.SparqlStatement.prototype, 'execute_async');

// ZNC prepends the original time to messages it replays
const REPLAY_REGEX = /^\[(\d\d):(\d\d):(\d\d)\] /;

// telepathy-idle sometimes misses a line break when receiving a lot of
// data, and appends the following raw message to the current one
const MERGED_REGEX =
    /\x01?:([^\s!:]+)!\S+ PRIVMSG (\S+) :(\x01ACTION )?(?=\[\d\d:\d\d:\d\d\] )/;

// Replayed messages don't include a timezone, but all timezones
// are offset by a multiple of 15 minutes
const TIMEZONE_STEP = 15 * 60;

// Allowed difference between our time and ZNC's, in seconds; outgoing
// messages may be held back for a while by flood protection
const MAX_TIME_DIFF = 5;
const MAX_TIME_DIFF_SELF = 60;

const MAX_LOADED_MESSAGES = 50000;
const ROWS_PER_IDLE = 200;
const ACK_DELAY = 200; // in ms

const QUERY = `
SELECT ?channel ?senderNick ?text ?time ?isAction ?isSelf {
  GRAPH polari:irc {
    ?msg a polari:Message;
      polari:time ?time;
      polari:sender ?sender;
      polari:text ?text;
      polari:channel ?channel.
    ?sender polari:nick ?senderNick .
    OPTIONAL { ?msg polari:isAction ?isAction }.
    BIND (EXISTS { ?sender a polari:SelfContact } AS ?isSelf).
  }
}
ORDER BY DESC(?time) LIMIT ${MAX_LOADED_MESSAGES}`;

/**
 * Recognizes messages that a bouncer sends again after reconnecting
 *
 * Messages are compared with the ones that were logged previously, so
 * messages that were missed are not mistaken for replayed ones.
 */
export default class ReplayFilter {
    static getDefault() {
        if (!this._singleton)
            this._singleton = new ReplayFilter();
        return this._singleton;
    }

    constructor() {
        // Number of known messages that already were replayed
        this._replayed = new Map();
        // Known messages that were received when they were sent
        this._live = new Map();
        // State of open channels
        this._channels = new Map();

        this.isReady = false;
        this.ready = this._load();
    }

    /**
     * @param {string} text - a message text
     * @returns {boolean} - whether the message was sent by a bouncer's playback
     */
    static isPlayback(text) {
        return REPLAY_REGEX.test(text);
    }

    /**
     * Check whether a message was received before
     *
     * The result is remembered while the channel is open, so
     * it is the same for everyone who is handling the message.
     *
     * @param {Tp.TextChannel} channel - the message's channel
     * @param {Tp.Message} tpMessage - a received message
     * @returns {boolean}
     */
    isKnown(channel, tpMessage) {
        const [id, valid] = tpMessage.get_pending_message_id();
        if (!valid)
            return false;

        const state = this._ensureChannel(channel);
        if (!state.results.has(id))
            state.results.set(id, this._checkMessage(state, tpMessage));
        return state.results.get(id);
    }

    /**
     * Keep track of an outgoing message
     *
     * @param {Tp.TextChannel} channel - the message's channel
     * @param {Tp.Message} tpMessage - a sent message
     */
    addSent(channel, tpMessage) {
        const {iri} = this._ensureChannel(channel);
        const {sender, text, isAction} = this._getInfo(tpMessage);
        const time = GLib.DateTime.new_now_utc().to_unix();
        this._addLive(this._getKey(iri, sender, isAction, text), time, true);
    }

    /**
     * Mark a known message as read
     *
     * @param {Tp.TextChannel} channel - the message's channel
     * @param {Tp.Message} tpMessage - a received message
     */
    acknowledge(channel, tpMessage) {
        // There may be thousands of messages, so combine requests
        const state = this._ensureChannel(channel);
        state.toAck.push(tpMessage);
        state.ackId ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, ACK_DELAY, () => {
            state.ackId = 0;
            this._flushAcks(channel, state.toAck.splice(0));
            return GLib.SOURCE_REMOVE;
        });
    }

    async _flushAcks(channel, messages) {
        try {
            await channel.ack_messages_async(messages);
        } catch (e) {
            console.debug(e);
        }
    }

    _ensureChannel(channel) {
        const path = channel.object_path;
        let state = this._channels.get(path);
        if (state)
            return state;

        const accountId = channel.connection.get_account().get_path_suffix();
        state = {
            iri: `urn:channel:${accountId}:${channel.identifier}`,
            results: new Map(),
            matched: new Map(),
            matchedLive: new Set(),
            toAck: [],
            ackId: 0,
        };
        this._channels.set(path, state);

        const id = channel.connect('invalidated', () => {
            channel.disconnect(id);
            if (state.ackId)
                GLib.source_remove(state.ackId);
            this._channels.delete(path);
        });
        return state;
    }

    _checkMessage(state, tpMessage) {
        const {time, ...info} = this._getInfo(tpMessage);

        if (!ReplayFilter.isPlayback(info.text)) {
            const key = this._getKey(state.iri, info.sender, info.isAction, info.text);
            this._addLive(key, time, false);
            // The message itself must not be matched before the next replay
            state.matchedLive.add(this._live.get(key).at(-1));
            return false;
        }

        // Check all parts, so each of them is known the next time
        const results = this._splitMerged({iri: state.iri, ...info}).map(
            part => this._checkReplayed(state, part));
        return results.every(known => known);
    }

    _splitMerged({iri, sender, isAction, text}) {
        const match = text.match(MERGED_REGEX);
        if (!match)
            return [{iri, sender, isAction, text}];

        const [separator, nextSender, target, action] = match;
        const accountIri = iri.slice(0, iri.indexOf(':', 'urn:channel:'.length));
        const channelName = /^[#&+!]/.test(target) ? target : nextSender;
        const rest = text.slice(match.index + separator.length);
        return [
            {iri, sender, isAction, text: text.slice(0, match.index)},
            ...this._splitMerged({
                iri: `${accountIri}:${channelName.toLowerCase()}`,
                sender: nextSender,
                isAction: !!action,
                text: action ? rest.replace(/\x01$/, '') : rest,
            }),
        ];
    }

    _checkReplayed(state, {iri, sender, isAction, text}) {
        const key = this._getKey(iri, sender, isAction, text);

        // Identical messages can be sent more than once,
        // so only match each known message once per replay
        const nMatched = state.matched.get(key) ?? 0;
        const nKnown = this._replayed.get(key) ?? 0;
        if (nMatched < nKnown) {
            state.matched.set(key, nMatched + 1);
            return true;
        }

        const [prefix, hours, minutes, seconds] = text.match(REPLAY_REGEX);
        const replayTime = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
        const liveKey = this._getKey(
            iri, sender, isAction, text.slice(prefix.length));
        const live = this._live.get(liveKey)?.find(m => {
            return !state.matchedLive.has(m) && this._isSameTime(m, replayTime);
        });
        if (live) {
            state.matchedLive.add(live);
            return true;
        }

        this._replayed.set(key, nKnown + 1);
        state.matched.set(key, nMatched + 1);
        return false;
    }

    _isSameTime({time, isSelf}, replayTime) {
        const diff = Math.abs(time - replayTime) % TIMEZONE_STEP;
        const maxDiff = isSelf ? MAX_TIME_DIFF_SELF : MAX_TIME_DIFF;
        return Math.min(diff, TIMEZONE_STEP - diff) <= maxDiff;
    }

    _getInfo(tpMessage) {
        const [text] = tpMessage.to_text();
        return {
            text,
            sender: tpMessage.sender.alias,
            isAction: tpMessage.get_message_type() === Tp.ChannelTextMessageType.ACTION,
            time: tpMessage.get_sent_timestamp() || tpMessage.get_received_timestamp(),
        };
    }

    _getKey(iri, sender, isAction, text) {
        return JSON.stringify([iri, sender.toLowerCase(), !!isAction, text]);
    }

    _addLive(key, time, isSelf) {
        if (!this._live.has(key))
            this._live.set(key, []);
        this._live.get(key).push({time, isSelf});
    }

    async _load() {
        try {
            const store = await Utils.getSparqlStore();
            const statement = store.query_statement(QUERY, null);
            const cursor = await statement.execute_async(null);
            await this._readRows(cursor);
            cursor.close();
        } catch (e) {
            console.warn(`Failed to load known messages: ${e.message}`);
        }
        this.isReady = true;
    }

    _readRows(cursor) {
        return new Promise((resolve, reject) => {
            GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                try {
                    for (let i = 0; i < ROWS_PER_IDLE; i++) {
                        if (!cursor.next(null)) {
                            resolve();
                            return GLib.SOURCE_REMOVE;
                        }
                        this._addRow(cursor);
                    }
                    return GLib.SOURCE_CONTINUE;
                } catch (e) {
                    reject(e);
                    return GLib.SOURCE_REMOVE;
                }
            });
        });
    }

    _addRow(cursor) {
        const [iri] = cursor.get_string(0);
        const [sender] = cursor.get_string(1);
        const [text] = cursor.get_string(2);
        const isAction = cursor.is_bound(4) && cursor.get_boolean(4);

        if (!ReplayFilter.isPlayback(text)) {
            const key = this._getKey(iri, sender, isAction, text);
            this._addLive(key, cursor.get_datetime(3).to_unix(), cursor.get_boolean(5));
            return;
        }

        for (const part of this._splitMerged({iri, sender, isAction, text})) {
            const key = this._getKey(part.iri, part.sender, part.isAction, part.text);
            this._replayed.set(key, (this._replayed.get(key) ?? 0) + 1);
        }
    }
}
