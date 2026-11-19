// Test-process preload only; never imported by the application/build.
// A missing mock must fail instead of contacting an email/payment/AI provider.
const net = require("node:net");
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  let options = args[0];
  if (Array.isArray(options)) options = options[0];
  let host = "localhost";
  if (options && typeof options === "object") host = options.host || options.hostname || "localhost";
  else if (typeof args[1] === "string") host = args[1];
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new Error("Synthetic tests block non-loopback networking");
  }
  return connect.apply(this, args);
};
