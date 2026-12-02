let count = 0;
document.querySelector("button").onclick = () => {
  document.querySelector("[aria-live]").textContent = `Clicks: ${++count}`;
};

const multiline = document.querySelector("#multiline");
const multilineValue = document.querySelector("#multiline-value");
const updateMultiline = () => {
  multilineValue.textContent = JSON.stringify(multiline.value);
};
multiline.addEventListener("input", updateMultiline);
multiline.addEventListener("change", updateMultiline);
updateMultiline();
