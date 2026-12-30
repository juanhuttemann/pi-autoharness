import unittest
from http_cache import HttpCache, Request, Response

class TestSmoke(unittest.TestCase):
    def test_basic_get(self):
        t = [1000.0]
        cache = HttpCache(shared=True, clock=lambda: t[0])
        calls = [0]
        def origin(req):
            calls[0] += 1
            return Response(200, {"Cache-Control": "max-age=60", "Date": "Wed, 30 Dec 2026 00:00:00 GMT"}, b"ok")
        r1 = cache.handle(Request("GET", "https://example.com/a"), origin)
        r2 = cache.handle(Request("GET", "https://example.com/a"), origin)
        self.assertEqual(r1.body, b"ok")
        self.assertEqual(r2.body, b"ok")
        self.assertEqual(calls[0], 1)

if __name__ == "__main__":
    unittest.main()
