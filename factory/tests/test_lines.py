import unittest

from lines import (apply_voices, assign_speakers, cos, fill_times, overlap_seconds, sentence_parts, union_seconds,
                   label_agreement, words_to_lines)


def W(w, t0, t1, p=0.9, spk=None):
    return {'w': w, 't0': t0, 't1': t1, 'p': p, 'spk': spk}


class FillTimes(unittest.TestCase):
    def test_a_word_without_times_sits_between_its_neighbours(self):
        out = fill_times([W('I', 0, 0.2), {'w': '42', 't0': None, 't1': None, 'p': None}, W('times', 1.0, 1.3)])
        self.assertEqual(len(out), 3)
        self.assertEqual((out[1]['t0'], out[1]['t1']), (0.2, 1.0))

    def test_at_the_start(self):
        out = fill_times([{'w': 'x', 't0': None, 't1': None}, W('y', 2.0, 2.5)])
        self.assertAlmostEqual(out[0]['t0'], 1.7)
        self.assertEqual(out[0]['t1'], 2.0)

    def test_nothing_to_go_on(self):
        self.assertEqual(fill_times([{'w': 'x', 't0': None, 't1': None}]), [])


class AssignSpeakers(unittest.TestCase):
    def test_most_overlap_wins(self):
        turns = [(0, 1.0, 'A'), (1.0, 3.0, 'B')]
        ws = assign_speakers([W('a', 0.1, 0.5), W('b', 0.8, 1.6), W('c', 2.0, 2.5)], turns)
        self.assertEqual([w['spk'] for w in ws], ['A', 'B', 'B'])

    def test_between_turns_the_nearest_one(self):
        ws = assign_speakers([W('x', 1.2, 1.4), W('y', 4.5, 4.8)], [(0, 1.0, 'A'), (5.0, 6.0, 'B')])
        self.assertEqual([w['spk'] for w in ws], ['A', 'B'])

    def test_no_turns(self):
        self.assertIsNone(assign_speakers([W('x', 0, 1)], [])[0]['spk'])


class WordsToLines(unittest.TestCase):
    def test_pauses_and_speaker_changes(self):
        ws = [W('Hello', 0, 0.4, spk='A'), W('there.', 0.5, 0.9, spk='A'),  # one line: 0.1 s pause
              W('Hi.', 1.0, 1.3, spk='B'),                                  # another speaker
              W('Again', 2.5, 2.9, spk='B')]                                # 1.2 s pause: a new line
        ls = words_to_lines(ws)
        self.assertEqual([(l['spk'], l['text']) for l in ls], [('A', 'Hello there.'), ('B', 'Hi.'), ('B', 'Again')])
        self.assertEqual((ls[0]['t0'], ls[0]['t1']), (0, 0.9))
        self.assertAlmostEqual(ls[0]['conf'], 0.9)
        self.assertEqual(ls[0]['words'], 2)

    def test_a_long_line_splits_at_the_sentence_end_nearest_the_middle(self):
        names = ['w0', 'w1', 'w2.', 'w3', 'w4', 'w5.', 'w6', 'w7', 'w8', 'w9']
        ws = [W(n, i * 0.8, i * 0.8 + 0.7, spk='A') for i, n in enumerate(names)]
        ls = words_to_lines(ws)
        self.assertEqual([l['text'] for l in ls], ['w0 w1 w2. w3 w4 w5.', 'w6 w7 w8 w9'])

    def test_without_punctuation_at_the_biggest_pause(self):
        ws, t = [], 0.0
        for i in range(10):
            ws.append(W(f'w{i}', t, t + 0.6, spk='A'))
            t += 0.6 + (0.5 if i == 3 else 0.1)
        ls = words_to_lines(ws)
        self.assertEqual([l['text'] for l in ls], ['w0 w1 w2 w3', 'w4 w5 w6 w7 w8 w9'])

    def test_every_line_ends_up_short_enough(self):
        ws = [W(f'w{i}' + ('.' if i % 5 == 4 else ''), i * 0.55, i * 0.55 + 0.5, spk='A') for i in range(30)]
        ls = words_to_lines(ws)
        self.assertGreater(len(ls), 2)
        self.assertTrue(all(l['t1'] - l['t0'] <= 6.0 for l in ls))
        self.assertEqual(sum(l['words'] for l in ls), 30)

    def test_empty_words_are_skipped(self):
        self.assertEqual(words_to_lines([W(' ', 0, 1, spk='A')]), [])


class SentenceParts(unittest.TestCase):
    def test_one_span_per_sentence(self):
        ws = [W('Not', 0, 0.3), W('that.', 0.3, 1.5), W('Right,', 1.6, 1.9), W('Harold?', 1.9, 2.4),
              W('Oh,', 2.6, 2.8), W('no!', 2.8, 3.1), W('No,', 3.3, 3.5), W('of', 3.5, 3.6), W('course', 3.6, 3.9), W('not.', 3.9, 4.3)]
        # "Oh, no!" (0.5 s) is too short on its own and joins the next sentence
        self.assertEqual(sentence_parts(ws), [(0, 1.5), (1.6, 2.4), (2.6, 4.3)])

    def test_a_short_last_sentence_joins_the_one_before(self):
        self.assertEqual(sentence_parts([W('Hello', 0, 0.5), W('there.', 0.5, 1.2), W('Hi.', 1.4, 1.7)]), [(0, 1.7)])

    def test_no_punctuation_is_one_part(self):
        self.assertEqual(sentence_parts([W('and', 0, 0.4), W('then', 0.5, 0.9)]), [(0, 0.9)])

    def test_lines_carry_their_parts(self):
        ls = words_to_lines([W('Go.', 0, 0.8, spk='A'), W('Now!', 0.9, 1.7, spk='A')])
        self.assertEqual(ls[0]['parts'], [(0, 0.8), (0.9, 1.7)])


class Voices(unittest.TestCase):
    def test_two_people_in_one_line(self):
        lines = [{'spk': 'A', 'parts': [(0, 1), (1, 2)]}, {'spk': 'B', 'parts': [(3, 4)]}, {'spk': 'A', 'parts': [(5, 6), (6, 7)]}]
        prints = [[1, 0, 0], [0, 1, 0],   # line 1: two different voices
                  [0, 0, 2],              # line 2: one sentence, not unit length
                  [1, 0.1, 0], [0.9, 0, 0.1]]  # line 3: the same voice twice
        voices = apply_voices(lines, prints)
        self.assertAlmostEqual(lines[0]['mix'], 0.0)
        self.assertIsNone(lines[1]['mix'], 'one sentence: nothing to compare')
        self.assertGreater(lines[2]['mix'], 0.9)
        self.assertEqual(set(voices), {'A', 'B'})
        self.assertAlmostEqual(cos(voices['B'], [0, 0, 1]), 1.0)
        self.assertAlmostEqual(sum(x * x for x in voices['A']), 1.0)

    def test_missing_voiceprints_are_skipped(self):
        lines = [{'spk': 'A', 'parts': [(0, 1), (1, 2)]}]
        self.assertEqual(apply_voices(lines, [None, [1, 0]]), {'A': [1.0, 0.0]})
        self.assertIsNone(lines[0]['mix'])


class Overlap(unittest.TestCase):
    def test_union(self):
        self.assertEqual(union_seconds([(0, 2), (1, 3), (5, 6)], 0, 10), 4)
        self.assertEqual(union_seconds([(0, 2)], 1, 10), 1)

    def test_overlapping_speech(self):
        self.assertEqual(overlap_seconds([(0, 2, 'A'), (1, 3, 'B'), (5, 6, 'A')], 0, 10), 1.0)
        self.assertEqual(overlap_seconds([(0, 4, 'A'), (1, 3, 'B'), (2, 5, 'C')], 0, 10), 3.0)
        self.assertEqual(overlap_seconds([(0, 2, 'A'), (1, 3, 'B')], 1.5, 10), 0.5)
        self.assertEqual(overlap_seconds([(0, 1, 'A'), (1, 2, 'B')], 0, 10), 0.0)



class LabelAgreementTest(unittest.TestCase):
    def test_same_split_with_other_names(self):
        self.assertEqual(label_agreement(['A', 'A', 'B', 'B'], ['x', 'x', 'y', 'y']), 1.0)

    def test_one_word_differs(self):
        self.assertEqual(label_agreement(['A', 'A', 'B', 'B'], ['x', 'x', 'x', 'y']), 0.75)

    def test_one_to_one(self):
        # everything in one label on the other side: only the bigger group can match it
        self.assertEqual(label_agreement(['A', 'A', 'A', 'B'], ['x', 'x', 'x', 'x']), 0.75)

    def test_unlabelled_words_are_left_out(self):
        self.assertEqual(label_agreement(['A', None, 'B'], ['x', 'y', 'z']), 1.0)
        self.assertIsNone(label_agreement([None], ['x']))


if __name__ == '__main__':
    unittest.main()
