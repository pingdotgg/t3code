const boxes = [...document.querySelectorAll(".steps input")];
const count = document.getElementById("count");
const show = () => {
  if (count)
    count.textContent = `${boxes.filter((box) => box.checked).length} of ${boxes.length} done`;
};
for (const box of boxes) box.addEventListener("change", show);
show();
