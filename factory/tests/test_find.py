import random
import unittest

import find


def E(vid, title='Pulp Fiction (4/12) Movie CLIP - Uncomfortable Silence (1994) HD', duration=160, src='Movieclips', need=False):
    return {'id': vid, 'title': title, 'duration': duration, 'src': src, 'need_scene_word': need}


class Titles(unittest.TestCase):
    def test_scenes_pass(self):
        for t in ['Pulp Fiction (4/12) Movie CLIP - Uncomfortable Silence (1994) HD',
                  'Shrek 2 (2004) - An Awkward Dinner Scene (2/10) | Movieclips',
                  'Cast Away (2000) - Wilson Scene', 'Kramer vs. Kramer (1979) - Breakfast Scene',
                  'The Office - Job Interview Scene', 'Short Circuit (1986) - Number Five Is Alive Scene']:
            self.assertTrue(find.title_ok(t, need_scene_word=True), t)

    def test_not_scenes(self):
        for t in ['Pulp Fiction Official Trailer #1 (1994)', 'Top 10 Movie Dinner Scenes', 'Shrek 2 - Holding Out for a Hero Song',
                  'The Office Bloopers Season 3', 'Breaking Bad Ending Explained', 'Cast Interview: Friends Reunion',
                  'Every Time Michael Says That', 'Friends #shorts', 'Seinfeld Reaction | First Time Watching',
                  'The Simpsons Theme Song Lyrics', 'Movie dance scene compilation']:
            self.assertFalse(find.title_ok(t, need_scene_word=True), t)

    def test_searches_need_the_word_scene_or_clip(self):
        self.assertFalse(find.title_ok('Michael Scott being Michael for 10 minutes straight', need_scene_word=True))
        self.assertTrue(find.title_ok('Michael Scott being Michael for 10 minutes straight', need_scene_word=False))


class Pick(unittest.TestCase):
    def test_filters(self):
        entries = [E('aaaaaaaaaaa'), E('bbbbbbbbbbb', duration=40), E('ccccccccccc', duration=900), E('ddddddddddd'),
                   E('eeeeeeeeeee', title='Official Trailer'), E('not-an-id'), E('aaaaaaaaaaa'), E('fffffffffff', duration=None)]
        got = [e['id'] for e in find.pick(entries, skip={'ddddddddddd'}, n=10, rng=random.Random(1))]
        self.assertEqual(sorted(got), ['aaaaaaaaaaa', 'fffffffffff'], 'length unknown is fine; duplicates once')

    def test_sources_take_turns(self):
        many = [E(f'mc{k:09d}', src='Movieclips') for k in range(30)]
        few = [E(f'of{k:09d}', src='search: the office us scene', need=True,
                 title=f'The Office - Scene {k}') for k in range(3)]
        got = find.pick(many + few, skip=set(), n=6, rng=random.Random(2))
        self.assertEqual(len(got), 6)
        self.assertEqual(sum(1 for e in got if e['src'] == 'Movieclips'), 3)
        self.assertEqual(len({e['id'] for e in got}), 6)

    def test_runs_out(self):
        self.assertEqual(len(find.pick([E('aaaaaaaaaaa')], set(), 5)), 1)
        self.assertEqual(find.pick([], set(), 5), [])


class FamousAndFunny(unittest.TestCase):
    def test_few_views_are_dropped(self):
        a, b, c = E('aaaaaaaaaaa'), E('bbbbbbbbbbb'), E('ccccccccccc')
        a['views'], b['views'] = 5_000_000, 40_000
        got = sorted(e['id'] for e in find.candidates([a, b, c], set()))
        self.assertEqual(got, ['aaaaaaaaaaa', 'ccccccccccc'], 'views unknown: kept')

    def test_scores_keep_the_funny_ones(self):
        es = [E('aaaaaaaaaaa'), E('bbbbbbbbbbb'), E('ccccccccccc')]
        kept = find.apply_scores(es, {'aaaaaaaaaaa': 9, 'bbbbbbbbbbb': 3})
        self.assertEqual([e['id'] for e in kept], ['aaaaaaaaaaa', 'ccccccccccc'], 'not rated: kept')
        self.assertEqual(kept[0]['score'], 9)

    def test_best_first(self):
        es = [E(f'v{k:010d}', src='s') for k in range(5)]
        for k, e in enumerate(es):
            e['score'], e['views'] = [7, 10, 8, 10, 9][k], [9e6, 2e6, 5e6, 3e6, 1e6][k]
        got = [e['id'] for e in find.pick(es, set(), 3, rng=random.Random(3))]
        self.assertEqual(got, ['v0000000003', 'v0000000001', 'v0000000004'], 'score first, then views')


    def test_big_casts_first(self):
        es = [E(f'v{k:010d}', src='s') for k in range(4)]
        for k, e in enumerate(es):
            e['score'], e['views'] = [10, 7, 9, 8][k], 1e6
        kept = find.apply_scores(es, {}, {'v0000000001': 6, 'v0000000003': 2})
        self.assertEqual(kept[1]['cast'], 6)
        got = [e['id'] for e in find.pick(kept, set(), 4, rng=random.Random(1))]
        self.assertEqual(got, ['v0000000001', 'v0000000000', 'v0000000002', 'v0000000003'], '6 people talking: first')
        self.assertEqual([e['id'] for e in find.best_first(kept)][0], 'v0000000001')


class Pool(unittest.TestCase):
    def test_best_first(self):
        es = [{'id': 'a', 'score': 8, 'views': 1}, {'id': 'b', 'score': 9, 'views': 1}, {'id': 'c', 'score': 8, 'views': 5},
              {'id': 'd'}]
        self.assertEqual([e['id'] for e in find.best_first(es)], ['b', 'c', 'a', 'd'])

    def test_runners_for(self):
        self.assertEqual(find.runners_for(0, 4, 100), 0)
        self.assertEqual(find.runners_for(8, 4, 100), 1, 'a handful of videos: one runner')
        self.assertEqual(find.runners_for(20, 4, 100), 2)
        self.assertEqual(find.runners_for(68, 4, 100), 4, 'never more than asked')


class Split(unittest.TestCase):
    def test_dealt_evenly(self):
        self.assertEqual(find.split(list(range(7)), 3), [[0, 3, 6], [1, 4], [2, 5]])
        self.assertEqual(find.split([1], 4), [[1]])
        self.assertEqual(find.split([], 2), [])

    def test_videos_per_runner(self):
        self.assertEqual(find.videos_per_runner(100), 17)
        self.assertEqual(find.videos_per_runner(10), 4)


class Sources(unittest.TestCase):
    def test_the_file_is_valid(self):
        s = find.load_sources()
        self.assertTrue(s['channels'] and s['searches'])
        for ch in s['channels']:
            self.assertTrue(ch['url'].startswith('https://www.youtube.com/'))
        self.assertEqual(len(s['searches']), len(set(s['searches'])))
        self.assertGreaterEqual(len(s['searches']), s['searches_per_run'])
        both = s['searches'] + s['big_searches']
        self.assertEqual(len(both), len(set(both)), 'no search twice')
        self.assertGreaterEqual(len(s['big_searches']), s['big_searches_per_run'])
        self.assertTrue(all('scene' in q for q in s['big_searches']), 'titles must say scene, so ask for scenes')


if __name__ == '__main__':
    unittest.main()
