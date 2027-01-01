import unittest

from source import value


class ValueTest(unittest.TestCase):
    def test_value(self):
        """[value-two]"""
        self.assertEqual(value, 2)
