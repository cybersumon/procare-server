import express from "express";

const app = express();

app.disable("x-powered-by");

// স্বাস্থ্য পরীক্ষা নির্দিষ্ট তথ্যই ফেরায়; এখানে গোপন বা সিস্টেম তথ্য রাখা হয় না।
app.get("/api/health", (_request, response) => {
  response.status(200).json({
    success: true,
    service: "ProCare API",
    status: "ok",
  });
});

export default app;
