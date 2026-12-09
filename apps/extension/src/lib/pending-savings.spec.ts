import { isOrderConfirmationUrl } from "./pending-savings";

jest.mock("./storage");

describe("isOrderConfirmationUrl", () => {
  it.each([
    "https://shop.test/checkouts/c/hwn1abcd2efgh/thank-you",
    "https://shop.test/12345/checkouts/abc/thank_you",
    "https://shop.test/checkout/order-received/4821/?key=wc_order_x",
    "https://shop.test/checkout/onepage/success/",
    "https://shop.test/checkout/order-confirmation/99",
    "https://shop.test/thank-you-page/abc",
    "https://shop.test/commerce/order-confirmed?orderId=1",
    "https://shop.test/orderconfirmation?id=1",
    "https://shop.test/checkout/confirmation",
    "https://shop.test/checkout/thank-you.html",
    "https://shop.test/checkout?step=thank_you",
    "https://shop.test/purchase-complete",
  ])("matches %s", (url) => expect(isOrderConfirmationUrl(url)).toBe(true));

  it.each([
    "https://shop.test/checkout",
    "https://shop.test/checkouts/c/hwn1abcd2efgh/information",
    "https://shop.test/checkout/review",
    "https://shop.test/checkout/confirm",
    "https://shop.test/checkout/payment",
    "https://shop.test/cart",
    "https://shop.test/account/orders",
    "https://shop.test/products/order-received-tshirt-fan",
    "https://shop.test/products/thank-you-card",
    "https://shop.test/blog/how-to-say-thank_you",
    "chrome://thank-you",
    "not a url",
  ])("does not match %s", (url) => expect(isOrderConfirmationUrl(url)).toBe(false));
});
