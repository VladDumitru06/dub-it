import unittest

import cut


def L(spk, t0, t1, conf=0.9, words=4, text=None):
    return {'spk': spk, 't0': t0, 't1': t1, 'text': text or f'{spk} at {t0:g}.', 'conf': conf, 'words': words}


def talk(speakers, n, line=2.0, gap=0.7, start=1.0, **kw):
    """n lines taking turns between the speakers."""
    out, t = [], start
    for i in range(n):
        out.append(L(speakers[i % len(speakers)], t, t + line, **kw))
        t += line + gap
    return out


def turns_of(lines):
    return [(l['t0'], l['t1'], l['spk']) for l in lines]


class Find(unittest.TestCase):
    def test_a_conversation_gives_windows_of_the_right_length(self):
        lines = talk('AB', 40)
        good, why = cut.find(lines, turns_of(lines), 120)
        self.assertTrue(good)
        for w in good:
            self.assertGreaterEqual(w['b'] - w['a'], cut.MIN_WIN)
            self.assertLessEqual(w['b'] - w['a'], cut.MAX_WIN, 'two roles: 75 s at most')
            self.assertEqual(w['roles'], 2)
        self.assertEqual(good, sorted(good, key=lambda w: -w['score']))

    def test_windows_start_and_end_in_pauses(self):
        lines = talk('AB', 30, gap=0.3)  # no pause of 0.5 s anywhere: only the whole stretch can be cut
        lines += talk('AB', 2, gap=0.3, start=lines[-1]['t1'] + 3)
        good, _ = cut.find(lines, turns_of(lines), 200)
        starts = {round(w['a'], 2) for w in good}
        self.assertEqual(starts, {0.6}, 'only before the first line (1.0 s minus 0.4 s of padding)')

    def test_padding(self):
        lines = talk('AB', 20)
        good, _ = cut.find(lines, turns_of(lines), 60)
        first = min(good, key=lambda w: w['a'])
        self.assertAlmostEqual(first['a'], 0.6)
        inner = [w for w in good if w['i'] > 0]
        self.assertTrue(all(abs((lines[w['i']]['t0'] - w['a']) - 0.35) < 1e-6 for w in inner), 'half the 0.7 s pause')

    def test_a_monologue_is_no_scene(self):
        lines = talk('A', 30)
        good, why = cut.find(lines, turns_of(lines), 100)
        self.assertEqual(good, [])
        self.assertIn('few_roles', why)

    def test_an_extra_with_one_short_line_is_allowed(self):
        lines = talk('AB', 16)
        lines.insert(5, L('C', lines[4]['t1'] + 0.1, lines[4]['t1'] + 0.5))
        good, _ = cut.find(lines, turns_of(lines), 60)
        self.assertTrue(any(w['speakers'] == 3 and w['roles'] == 2 for w in good))

    def test_three_roles(self):
        lines = talk('ABC', 18)
        good, _ = cut.find(lines, turns_of(lines), 60)
        self.assertEqual(max(w['roles'] for w in good), 3)

    def test_one_speaker_with_most_lines(self):
        lines = talk('AAAAB', 20)
        good, why = cut.find(lines, turns_of(lines), 60)
        self.assertEqual(good, [])
        self.assertIn('share', why)

    def test_too_little_speech(self):
        lines = talk('AB', 20, line=0.6, gap=2.0)
        good, why = cut.find(lines, turns_of(lines), 60)
        self.assertEqual(good, [])
        self.assertIn('speech', why)

    def test_crosstalk(self):
        lines = talk('AB', 20)
        turns = turns_of(lines) + [(l['t0'], l['t1'], 'B' if l['spk'] == 'A' else 'A') for l in lines]
        good, why = cut.find(lines, turns, 60)
        self.assertEqual(good, [])
        self.assertIn('overlap', why)

    def test_mumbling(self):
        lines = talk('AB', 20, conf=0.4)
        good, why = cut.find(lines, turns_of(lines), 60)
        self.assertEqual(good, [])
        self.assertIn('conf', why)

    def test_speaker_change_mid_sentence(self):
        lines = talk('AB', 20)
        lines[6]['text'] = 'I owe a'
        lines[7]['t0'] = lines[6]['t1'] + 0.04
        good, why = cut.find(lines, turns_of(lines), 60)
        self.assertIn('split', why)
        self.assertFalse(any(w['i'] <= 6 < w['j'] for w in good), 'no window keeps the bad change')

    def test_quick_handover_after_a_sentence_is_fine(self):
        self.assertEqual(cut.mid_sentence_changes([L('A', 0, 1, text='Go.'), L('B', 1.05, 2, text='No!'),
                                                   L('A', 2.1, 3, text='But—'), L('B', 3.1, 4, text='"Stop."'),
                                                   L('A', 4.6, 5, text='well'), L('B', 5.1, 6, text='so')]), 1)
        self.assertEqual(cut.mid_sentence_changes([L('A', 0, 1, text='and then'), L('A', 1.05, 2, text='he left.')]), 0,
                         'same speaker: not a change')

    def test_a_scene_starts_and_ends_with_whole_sentences(self):
        lines = talk('AB', 20)
        lines[0]['text'] = 'show did you have in mind?'
        lines[10]['text'] = 'Well,'
        good, why = cut.find(lines, turns_of(lines), 60)
        self.assertIn('cut_off', why)
        self.assertTrue(good)
        self.assertTrue(all(w['i'] != 0 and w['j'] != 10 for w in good))

    def test_a_sentence_carried_on_by_another_speaker(self):
        f = cut.mid_sentence_changes
        self.assertEqual(f([L('A', 0, 1, text='We offer only happiness'), L('B', 2.0, 3, text='and good greetings.')]), 1)
        self.assertEqual(f([L('A', 0, 1, text='What did you get her? A'), L('B', 3.5, 4, text='pen.')]), 1)
        self.assertEqual(f([L('A', 0, 1, text='We offer only happiness'), L('B', 5.5, 6, text='and good greetings.')]), 0,
                         'a long pause: a new turn')
        self.assertEqual(f([L('A', 0, 1, text='So I said'), L('B', 1.6, 3, text='What did you say?')]), 0,
                         'a new sentence: fine')
        self.assertEqual(f([L('A', 0, 1, text='Go home.'), L('B', 1.6, 3, text='and stay there.')]), 0,
                         'the first line ended a sentence')
        self.assertEqual(f([L('A', 0, 1, text='I think'), L('B', 1.6, 3, text='"maybe" is fine.')]), 1)

    def test_two_voices_in_one_line(self):
        lines = talk('AB', 20)
        for l in lines:
            l['mix'] = 0.7
        lines[8]['mix'] = 0.05
        good, why = cut.find(lines, turns_of(lines), 60)
        self.assertIn('mixed', why)
        self.assertFalse(any(w['i'] <= 8 <= w['j'] for w in good), 'no window keeps the mixed line')
        self.assertTrue(all(w['mix'] == 0.7 for w in good))

    def test_two_roles_with_the_same_voice(self):
        lines = talk('ABC', 24)
        voices = {'A': [1.0, 0.0, 0.0], 'B': [0.0, 1.0, 0.0], 'C': [0.8, 0.0, 0.6]}  # C sounds a lot like A
        good, why = cut.find(lines, turns_of(lines), 80, voices)
        self.assertEqual(good, [])
        self.assertIn('same_voice', why)
        good, _ = cut.find(lines, turns_of(lines), 80, {'A': [1.0, 0.0, 0.0], 'B': [0.0, 1.0, 0.0], 'C': [0.5, 0.5, 0.7071]})
        self.assertTrue(good)
        self.assertTrue(all(w['same'] == 0.5 for w in good))

    def test_without_voiceprints_the_voice_checks_are_skipped(self):
        lines = talk('AB', 20)
        good, _ = cut.find(lines, turns_of(lines), 60)
        self.assertTrue(good)
        self.assertTrue(all('mix' not in w and 'same' not in w for w in good))

    def test_a_big_cast_may_run_longer(self):
        lines = talk('ABCDEF', 44)  # six people, 2.7 s a line: about 119 s
        good, why = cut.find(lines, turns_of(lines), 125)
        longest = max(w['b'] - w['a'] for w in good)
        self.assertGreater(longest, cut.MAX_WIN, 'six roles: longer than 75 s is fine')
        self.assertLessEqual(longest, cut.BIG_WIN)
        self.assertTrue(all(w['roles'] >= cut.BIG_ROLES for w in good if w['b'] - w['a'] > cut.MAX_WIN))
        two = talk('AB', 44)
        good, why = cut.find(two, turns_of(two), 125)
        self.assertTrue(all(w['b'] - w['a'] <= cut.MAX_WIN for w in good))
        self.assertIn('long', why)

    def test_ten_roles_but_not_eleven(self):
        ten = talk('ABCDEFGHIJ', 30, line=1.5, gap=0.6)
        good, _ = cut.find(ten, turns_of(ten), 70)
        self.assertEqual(max(w['roles'] for w in good), 10)
        eleven = talk('ABCDEFGHIJK', 33, line=1.5, gap=0.6)
        _, why = cut.find(eleven, turns_of(eleven), 75)
        self.assertIn('speakers' if cut.MAX_SPEAKERS < 11 else 'many_roles', why)

    def test_unlabelled_words(self):
        lines = talk('AB', 20)
        lines[3]['spk'] = None
        _, why = cut.find(lines, turns_of(lines), 60)
        self.assertIn('unlabelled', why)


class Pick(unittest.TestCase):
    def setUp(self):
        self.lines = talk('AB', 60)  # 160 s
        self.good, _ = cut.find(self.lines, turns_of(self.lines), 170)

    def test_never_overlapping(self):
        chosen = cut.pick(self.good)
        self.assertGreaterEqual(len(chosen), 2)
        for x in chosen:
            for y in chosen:
                if x is not y:
                    self.assertFalse(x['a'] < y['b'] and y['a'] < x['b'])

    def test_a_turned_down_window_makes_room_for_the_next(self):
        best = self.good[0]
        chosen = cut.pick(self.good, accept=lambda w: w is not best)
        self.assertNotIn(best, chosen)
        self.assertTrue(chosen)

    def test_the_most_roles_first(self):
        small = {'a': 0, 'b': 30, 'roles': 2, 'score': 9}
        big = {'a': 40, 'b': 100, 'roles': 5, 'score': 3}
        bigger = {'a': 110, 'b': 160, 'roles': 6, 'score': 1}
        self.assertEqual(cut.pick([small, big, bigger], limit=1), [bigger])
        self.assertEqual(cut.pick([small, big], limit=2), [big, small])
        three = {'a': 40, 'b': 70, 'roles': 3, 'score': 3}
        self.assertEqual(cut.pick([small, three], limit=1), [small], 'under 4 roles: by score')

    def test_tries_are_limited(self):
        seen = []
        cut.pick(self.good, accept=lambda w: seen.append(w) or False, max_tries=3)
        self.assertEqual(len(seen), 3)

    def test_scene_lines(self):
        w = next(w for w in self.good if self.lines[w['i']]['spk'] == 'B')
        sl = cut.scene_lines(self.lines, w)
        self.assertEqual(sl[0]['s'], 0, 'the first speaker in the scene is number 0')
        self.assertEqual(sl[1]['s'], 1)
        self.assertAlmostEqual(sl[0]['t0'], self.lines[w['i']]['t0'] - w['a'], places=3)
        self.assertEqual(len(sl), w['j'] - w['i'] + 1)
        self.assertTrue(all(0 <= l['t0'] < l['t1'] <= w['b'] - w['a'] + 1e-6 for l in sl))


class ClipContext(unittest.TestCase):
    LINES = [
        {'spk': 'A', 't0': 0, 't1': 1, 'text': 'Play it, Sam.'},
        {'spk': 'B', 't0': 2, 't1': 3, 'text': 'Rick, what about us?'},
        {'spk': 'C', 't0': 4, 't1': 5, 'text': "Here's looking at you."},
        {'spk': 'B', 't0': 6, 't1': 7, 'text': 'Goodbye.'},
        {'spk': 'D', 't0': 8, 't1': 9, 'text': 'Boarding!'},
    ]

    def test_labels_and_marks(self):
        w = {'i': 1, 'j': 2}
        self.assertEqual(cut.clip_context(self.LINES, w),
                         'X1: Play it, Sam.\n[scene starts]\nS1: Rick, what about us?\nS2: Here\'s looking at you.\n[scene ends]\nS1: Goodbye.\nX2: Boarding!')

    def test_too_long_keeps_the_nearest(self):
        w = {'i': 1, 'j': 2}
        out = cut.clip_context(self.LINES, w, max_chars=110)
        self.assertIn('[scene starts]', out)
        self.assertIn('[scene ends]', out)
        self.assertLessEqual(len(out), 110)
        self.assertIn('Play it, Sam.', out, 'the line before fits')
        self.assertNotIn('Goodbye.', out, 'the line after does not')
        self.assertNotIn('Boarding!', out)


if __name__ == '__main__':
    unittest.main()
