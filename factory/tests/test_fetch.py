import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import fetch


class VideoId(unittest.TestCase):
    def test_links(self):
        for url in ['https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s', 'https://youtu.be/dQw4w9WgXcQ?si=abc',
                    'https://www.youtube.com/shorts/dQw4w9WgXcQ', 'https://m.youtube.com/watch?feature=share&v=dQw4w9WgXcQ',
                    'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ', 'dQw4w9WgXcQ', '  dQw4w9WgXcQ\n']:
            self.assertEqual(fetch.video_id(url), 'dQw4w9WgXcQ', url)

    def test_not_youtube(self):
        self.assertIsNone(fetch.video_id('https://example.com/watch?v=x'))
        self.assertIsNone(fetch.video_id('hello'))

    def test_several(self):
        self.assertEqual(fetch.split_urls(' a b,c\nd;; '), ['a', 'b', 'c', 'd'])
        self.assertEqual(fetch.split_urls(''), [])


class Classify(unittest.TestCase):
    def test_bot_check(self):
        err = "ERROR: [youtube] vWwF6_Djc3c: Sign in to confirm you’re not a bot. This helps protect our community."
        self.assertEqual(fetch.classify(err), 'blocked')
        self.assertEqual(fetch.classify('ERROR: unable to download: HTTP Error 429: Too Many Requests'), 'blocked')

    def test_the_video_itself(self):
        self.assertEqual(fetch.classify('ERROR: [youtube] abc: Video unavailable'), 'video')
        self.assertEqual(fetch.classify('ERROR: [youtube] abc: Private video. Sign in if you have access'), 'video')
        self.assertEqual(fetch.classify('ERROR: [youtube] abc: Sign in to confirm your age'), 'video')

    def test_anything_else(self):
        self.assertEqual(fetch.classify('ERROR: something odd'), 'other')
        self.assertEqual(fetch.first_error('debug\nERROR: first\nERROR: second'), 'ERROR: first')
        self.assertEqual(fetch.first_error('ERROR:\n  HTTP Error 403: Forbidden\n'), 'ERROR: HTTP Error 403: Forbidden')
        self.assertEqual(fetch.tail('a\n\nb\nc', 2), '    | b\n    | c')


ROTATED = ('WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in '
           'the browser as a security measure. For tips on how to effectively export YouTube cookies, see ...\n'
           "ERROR: [youtube] 8p0YBrmfLyA: Sign in to confirm you're not a bot. This helps protect our community.")
BOT = "ERROR: [youtube] 8p0YBrmfLyA: Sign in to confirm you're not a bot. This helps protect our community."


class ExpiredCookies(unittest.TestCase):
    def run_chain(self, stderr_for):
        def fake(args, timeout=300):
            return subprocess.CompletedProcess(args, 1, '', stderr_for('--cookies' in args))
        chain = fetch.Chain(ignore_rest=True, log=lambda *_: None)
        with mock.patch.dict(os.environ, {'YT_COOKIES': '# Netscape HTTP Cookie File'}), \
                mock.patch.object(fetch, '_ytdlp', fake), mock.patch.object(fetch, '_cookies_file', lambda: 'c.txt'):
            with self.assertRaises(fetch.Blocked):
                chain.info('8p0YBrmfLyA')
        return chain

    def test_rotated_cookies_are_noticed(self):
        chain = self.run_chain(lambda cookies: ROTATED if cookies else BOT)
        self.assertTrue(chain.cookies_dead)
        self.assertEqual(fetch.classify(ROTATED), 'blocked')

    def test_a_plain_bot_check_is_not_expired_cookies(self):
        self.assertFalse(self.run_chain(lambda cookies: BOT).cookies_dead)

    def test_only_the_cookie_method_counts(self):
        self.assertFalse(self.run_chain(lambda cookies: BOT if cookies else ROTATED).cookies_dead)


class Usable(unittest.TestCase):
    ok = {'duration': 180, 'playable_in_embed': True, 'age_limit': 0, 'live_status': 'not_live', 'availability': 'public'}

    def test_fine(self):
        self.assertIsNone(fetch.usable(self.ok, 600))

    def test_not(self):
        cases = [({'duration': 20}, 'too short'), ({'duration': 700}, 'too long'), ({'playable_in_embed': False}, 'embedding'),
                 ({'age_limit': 18}, 'age'), ({'live_status': 'is_live'}, 'live'), ({'availability': 'subscriber_only'}, 'availability')]
        for change, word in cases:
            self.assertIn(word, fetch.usable({**self.ok, **change}, 600), change)


class Skip(unittest.TestCase):
    def test_a_skipped_method_is_not_tried(self):
        chain = fetch.Chain({}, ignore_rest=True, log=lambda *a: None)
        chain.skip.add('dl:pot')
        with mock.patch.object(fetch, '_ytdlp') as run, mock.patch.dict(os.environ, {'YT_COOKIES': ''}):
            with self.assertRaises(fetch.Blocked) as e:
                chain.info('abcdefghijk')
            run.assert_not_called()
        self.assertIn('dl:pot: skipped', str(e.exception))


class Prefetched(unittest.TestCase):
    def test_a_downloaded_video(self):
        with tempfile.TemporaryDirectory() as root:
            d = Path(root) / 'abcdefghijk'
            d.mkdir()
            (d / 'info.json').write_text(json.dumps({'id': 'abcdefghijk', 'title': 'T'}), encoding='utf-8')
            (d / 'source.webm').write_bytes(b'x')
            (d / 'method.txt').write_text('yt-dlp + token plugin + cookies', encoding='utf-8')
            info, label, src = fetch.prefetched(root, 'abcdefghijk')
            self.assertEqual(info['title'], 'T')
            self.assertEqual(label, 'yt-dlp + token plugin + cookies')
            self.assertEqual(src.name, 'source.webm')

    def test_missing_or_half_done(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertIsNone(fetch.prefetched(root, 'abcdefghijk'))
            d = Path(root) / 'abcdefghijk'
            d.mkdir()
            (d / 'info.json').write_text('{}', encoding='utf-8')
            (d / 'source.webm.part').write_bytes(b'x')
            self.assertIsNone(fetch.prefetched(root, 'abcdefghijk'), 'an unfinished download does not count')
            (d / 'info.json').write_text('not json', encoding='utf-8')
            (d / 'source.m4a').write_bytes(b'x')
            self.assertIsNone(fetch.prefetched(root, 'abcdefghijk'))


if __name__ == '__main__':
    unittest.main()
