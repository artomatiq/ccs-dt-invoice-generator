const puppeteer = require("puppeteer");
const path = require("path");

(async () => {
  const browser = await puppeteer.launch({
    headless: true,
  });

  const page = await browser.newPage();

  // Resolve absolute path to index.html
  const filePath = `file://${path.resolve(__dirname, "index.html")}`;

  await page.goto(filePath, {
    waitUntil: "networkidle0",
  });

  // Ensure all images are fully loaded before generating PDF
  await page.evaluate(() => {
    return Promise.all(
      Array.from(document.images)
        .filter(img => !img.complete)
        .map(
          img =>
            new Promise(resolve => {
              img.onload = img.onerror = resolve;
            })
        )
    );
  });

  await page.pdf({
    path: "output.pdf",
    format: "Letter",
    printBackground: true,
    scale: 1,
    margin: {
      top: "0in",
      right: "0in",
      bottom: "0in",
      left: "0in",
    },
  });

  await browser.close();

  console.log("PDF generated");
})();