import { describe, it, expect } from 'vitest';
import { cleanPublicText, detectPrivate, lineDiff } from '../../src/issue/public-cleaning.js';

describe('public cleaning patterns', () => {
  it('replaces a chat attribution with a neutral sentence that keeps the date and public links', () => {
    const r = cleanPublicText('- Owner in the Telegram channel on 2026-11-20 (msg 48213): "please never ship this" https://github.com/rfcclub/orca/issues/3');
    expect(r.text).toBe('- The owner asked for this in a private conversation on 2026-11-20 (see https://github.com/rfcclub/orca/issues/3).');
    expect(r.text).not.toContain('please never ship this');
    expect(r.text).not.toContain('48213');
    expect(r.changes[0].kind).toBe('chat-attribution');
    expect(r.residual).toEqual([]);
  });

  it('replaces a translation note', () => {
    const r = cleanPublicText('Translated from Vietnamese: "làm cho sạch issues"');
    expect(r.text).toBe('The owner asked for this in a private conversation.');
  });

  it('removes message and chat ids', () => {
    const r = cleanPublicText('See the discussion (message_id: 99812).\nmsg#55123 has more\nthread_ts 1700000000.123456');
    expect(r.text).toBe('See the discussion.\nhas more\n');
    expect(r.text).not.toMatch(/\d{3,}/);
  });

  it('treats a chat named next to an id as an attribution line', () => {
    expect(cleanPublicText('chat id=123456789 said yes').text).toBe('The owner asked for this in a private conversation.');
  });

  it('keeps ordinary numbers next to the words thread or message', () => {
    const text = 'The worker runs 4 threads and retries a message 3 times; thread 1200 rows per batch.';
    expect(cleanPublicText(text).text).toBe(text);
  });

  it('turns home paths into a placeholder', () => {
    const r = cleanPublicText('Run /home/gary/orca/bin/orca, /Users/alice/dev/x or C:\\Users\\bob\\repo\\a.ts');
    expect(r.text).toBe('Run <home>/orca/bin/orca, <home>/dev/x or <home>\\repo\\a.ts');
  });

  it('turns well-known private directories into a placeholder', () => {
    const r = cleanPublicText('copied to /root/scratch and ~/.ssh/config, temp in /var/folders/xy/T');
    expect(r.text).toBe('copied to <private-dir>/scratch and <private-dir>/config, temp in <private-dir>/xy/T');
  });

  it('turns private network addresses into a placeholder', () => {
    const r = cleanPublicText('api at 192.168.1.20:8080, db 10.0.3.4, vpn 100.101.2.3, docker 172.17.0.2; public 8.8.8.8 stays');
    expect(r.text).toBe('api at <private-address>:8080, db <private-address>, vpn <private-address>, docker <private-address>; public 8.8.8.8 stays');
  });

  it('turns private host names into a placeholder', () => {
    const r = cleanPublicText('build on ci.internal and nas.local, tailnet box.tail1234.ts.net; github.com stays');
    expect(r.text).toBe('build on <private-host> and <private-host>, tailnet <private-host>; github.com stays');
  });

  it('leaves clean text unchanged', () => {
    const text = '## Problem\n\n`orca issue create` publishes intent.md as written.\n';
    const r = cleanPublicText(text);
    expect(r.text).toBe(text);
    expect(r.changes).toEqual([]);
  });

  it('detects what is left with line numbers', () => {
    expect(detectPrivate('ok\nreach 10.1.2.3 here')).toEqual([{ line: 2, kind: 'private-address', text: 'reach 10.1.2.3 here' }]);
  });

  it('shows only changed lines in the diff', () => {
    expect(lineDiff('a\nb\nc', 'a\nB\nc')).toBe('- 2: b\n+ 2: B');
  });
});
