import unittest
from kvstore.mvcc import MVCCStore

class TestSmoke(unittest.TestCase):
    def test_basic_put_commit(self):
        s = MVCCStore()
        tx = s.begin()
        tx.put("a", 1)
        tx.commit()
        tx2 = s.begin()
        self.assertEqual(tx2.get("a"), 1)

if __name__ == "__main__":
    unittest.main()
