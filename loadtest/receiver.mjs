// The merchant's webhook endpoint during a load test: answers 200 at once, counts what came.
import { createServer } from "node:http";

const port = Number(process.argv[2] ?? 8099);
let received = 0;
createServer((req, res) => {
  if (req.method === "GET") {
    res.end(JSON.stringify({ received }));
    return;
  }
  req.resume();
  req.on("end", () => {
    received += 1;
    res.end("ok");
  });
}).listen(port, "127.0.0.1", () => console.log(`receiver on :${port}`));
