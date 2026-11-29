import { describe, expect, it } from "vitest";
import { maskPhone, maskPhonesIn } from "../src/log-redact.js";

describe("maskPhone", () => {
  it("keeps only the last 4 digits", () => {
    expect(maskPhone("+15551234567")).toBe("***4567");
    expect(maskPhone("(555) 123-4567")).toBe("***4567");
    expect(maskPhone("72345")).toBe("***2345");
  });

  it("hides short, empty and non-numeric senders completely", () => {
    expect(maskPhone("1234")).toBe("***");
    expect(maskPhone("")).toBe("***");
    expect(maskPhone(undefined)).toBe("***");
    expect(maskPhone(null)).toBe("***");
    expect(maskPhone("AMAZON")).toBe("***");
  });
});

describe("maskPhonesIn", () => {
  it("masks numbers embedded in free text", () => {
    expect(maskPhonesIn("agent:main:sms-gateway:direct:+15551234567")).toBe(
      "agent:main:sms-gateway:direct:***4567",
    );
    expect(maskPhonesIn("Error: bad number 15551234567 and +447700900123")).toBe(
      "Error: bad number ***4567 and ***0123",
    );
  });

  it("leaves short numbers and plain text alone", () => {
    expect(maskPhonesIn("agent:main:main")).toBe("agent:main:main");
    expect(maskPhonesIn("HTTP 500 after 1234 ms")).toBe("HTTP 500 after 1234 ms");
    expect(maskPhonesIn(undefined)).toBe("");
  });
});
