"""upload.redo_all_ai: how long it keeps asking the server to name waiting scenes."""
import unittest
from unittest import mock

try:
    import upload
except ImportError:  # requests isn't installed where the plan job runs the tests (factory-test.yml installs it)
    upload = None


def answers(*rs):
    """A fake redo_ai that gives these answers in turn (an Exception instance is raised)."""
    it = iter(rs)

    def fake(limit=2):
        r = next(it)
        if isinstance(r, Exception):
            raise r
        return r
    return fake


@unittest.skipIf(upload is None, 'requests is not installed')
class RedoAll(unittest.TestCase):
    def run_with(self, rs, **kw):
        with mock.patch.object(upload, 'redo_ai', answers(*rs)), mock.patch.object(upload.time, 'sleep') as sleep:
            got = upload.redo_all_ai(log=lambda *a: None, **kw)
        return got, sleep.call_count

    def test_quick_by_default(self):
        got, slept = self.run_with([{'fixed': ['a', 'b'], 'left': 3}, {'fixed': [], 'left': 3}])
        self.assertEqual(got, (2, 3))
        self.assertEqual(slept, 0, 'the plan job does not wait')

    def test_stops_when_nothing_is_left(self):
        got, _ = self.run_with([{'fixed': ['a'], 'left': 1}, {'fixed': ['b'], 'left': 0}], patience=5)
        self.assertEqual(got, (2, 0))

    def test_patient_waits_through_rate_limits(self):
        rs = [{'fixed': ['a'], 'left': 4}, {'fixed': [], 'left': 4}, RuntimeError('HTTP 503'),
              {'fixed': ['b', 'c'], 'left': 2}, {'fixed': [], 'left': 2}, {'fixed': [], 'left': 2}, {'fixed': [], 'left': 2}]
        got, slept = self.run_with(rs, rounds=50, patience=2)
        self.assertEqual(got, (3, 2))
        self.assertEqual(slept, 4, 'two pauses, progress resets the count, then two more')


if __name__ == '__main__':
    unittest.main()
