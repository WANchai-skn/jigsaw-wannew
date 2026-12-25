# ติดตั้งเกมจิ๊กซอว์: Turso + GitHub + Netlify

ไฟล์ใน repository ต้องวางแบบนี้

    index.html
    netlify.toml
    netlify/functions/db.mjs

## 1) Turso (ฐานข้อมูล)
1. สมัครที่ https://turso.tech แล้วกด Create Database เช่นชื่อ jigsaw (เลือกภูมิภาคใกล้ไทย เช่น สิงคโปร์หรือโตเกียว ถ้ามี)
2. คัดลอก Database URL (ขึ้นต้น libsql://)
3. กด Create Token สิทธิ์ Read & Write แล้วคัดลอกไว้
ไม่ต้องสร้างตารางเอง โปรแกรมสร้างให้

## 2) GitHub
1. สร้าง repository ชื่อ jigsaw
2. แตกไฟล์ zip แล้วในหน้า repo กด Add file > Upload files ลากไฟล์ index.html, netlify.toml และ **โฟลเดอร์** netlify เข้าไป
3. กด Commit changes แล้วตรวจว่ามีไฟล์ netlify/functions/db.mjs จริง

## 3) Netlify
1. สมัคร https://netlify.com ด้วยบัญชี GitHub
2. Add new project > Import an existing project > GitHub > เลือก jigsaw
3. ช่อง Build command เว้นว่าง แล้วกด Deploy
4. ไปที่ Project configuration > Environment variables เพิ่ม 2 ตัว (ชื่อต้องตรงเป๊ะ)
   - TURSO_DATABASE_URL = libsql://...
   - TURSO_AUTH_TOKEN = token ที่คัดลอกไว้
5. ไปที่ Deploys > Trigger deploy > Deploy project (จำเป็น ค่าใหม่จึงจะมีผล)
ห้ามใส่ Token ลงในโค้ดหรือ GitHub

## 4) เล่นกับเพื่อน
1. เปิดลิงก์ https://ชื่อไซต์.netlify.app จุดข้างปุ่ม "ฐานข้อมูล" ต้องเป็นสีเขียว
2. คนแรกเลือก 2 คน แข่งพร้อมกัน > สร้างห้องใหม่ แล้วส่งลิงก์และรหัส 4 หลักให้เพื่อน
3. เพื่อนเลือก เข้าร่วมห้องด้วยรหัส แล้วเจ้าของห้องกด เริ่มแข่ง
ระหว่างแข่งอย่ารีเฟรชหน้า ถ้าจะออกจากห้องรอให้กดปุ่ม "ออกจากห้อง"

## แก้ปัญหา
- จุดไม่เขียว: เปิด https://ชื่อไซต์.netlify.app/api/db ถ้าขึ้น "POST only" แปลว่าฟังก์ชันทำงานแล้ว ให้ตรวจชื่อและค่าตัวแปร แล้ว deploy ใหม่
- ถ้าขึ้นหน้า 404: ตำแหน่งไฟล์ db.mjs ผิด
- ดูข้อความผิดพลาดได้ที่ Netlify > Logs > Functions

## โควตาฟรี
Netlify Free มีเครดิตจำกัดต่อเดือน และการ deploy แต่ละครั้งใช้เครดิต จึงควรแก้หลายอย่างแล้ว commit ทีเดียว
