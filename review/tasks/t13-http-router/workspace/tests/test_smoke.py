import unittest
from router import Response, Router


class TestSmoke(unittest.TestCase):
    def test_basic_get(self):
        app = Router()
        app.get("/hello", lambda req: Response(200, "world"))
        res = app.dispatch("GET", "/hello")
        self.assertEqual(res.status, 200)
        self.assertEqual(res.body, "world")

    def test_param_capture(self):
        app = Router()
        app.get("/users/:id", lambda req: Response(200, req.params["id"]))
        res = app.dispatch("GET", "/users/42")
        self.assertEqual(res.status, 200)
        self.assertEqual(res.body, "42")

    def test_not_found(self):
        app = Router()
        res = app.dispatch("GET", "/missing")
        self.assertEqual(res.status, 404)


if __name__ == "__main__":
    unittest.main()
