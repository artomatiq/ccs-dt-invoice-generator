import { DynamoDBClient } from "@aws-sdk/client-dynamodb"
import {
    DynamoDBDocumentClient,
    QueryCommand,
    TransactWriteCommand,
    UpdateCommand,
    PutCommand,
} from "@aws-sdk/lib-dynamodb"
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3"
import chromium from "@sparticuz/chromium"
import puppeteer from "puppeteer-core"
import fs from "fs"
import path from "path"

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}))
const s3 = new S3Client({})

const TABLE = "ticket-db"
const INVOICE_TABLE = "invoice-db"
const BUCKET = "ccs-ticket-app"
const INDEX = "status-date-index"
const RATE = 105

export const handler = async (event) => {
    const { date } = JSON.parse(event.body)

    if (!date) {
        return {
            statusCode: 400,
            body: JSON.stringify({
                error: "InvoiceGenerator Lambda: date required in request body M/D/YYYY",
            }),
        }
    }

    // 1. FETCH POPULATED TICKETS FOR DATE
    const queryRes = await dynamo.send(
        new QueryCommand({
            TableName: TABLE,
            IndexName: INDEX,
            KeyConditionExpression: "#status = :status AND #date = :date",
            ExpressionAttributeNames: {
                "#status": "status",
                "#date": "date",
            },
            ExpressionAttributeValues: {
                ":status": "populated",
                ":date": date,
            },
        }),
    )

    const tickets = queryRes.Items || []

    if (tickets.length === 0) {
        return {
            statusCode: 404,
            body: JSON.stringify({
                error: "InvoiceGenerator Lambda: No tickets found",
            }),
        }
    }

    // 2. ATTEMPT TO LOCK ALL TICKETS (ATOMIC CLAIM)
    const transactItems = tickets.map((t) => ({
        Update: {
            TableName: TABLE,
            Key: { ticketId: t.ticketId },
            UpdateExpression: "SET invoiceStatus = :generating",
            ConditionExpression:
                "#status = :populated AND attribute_not_exists(invoiceStatus)",
            ExpressionAttributeNames: {
                "#status": "status",
            },
            ExpressionAttributeValues: {
                ":populated": "populated",
                ":generating": "generating",
            },
        },
    }))

    try {
        await dynamo.send(
            new TransactWriteCommand({
                TransactItems: transactItems,
            }),
        )
    } catch (err) {
        return {
            statusCode: 409,
            body: JSON.stringify({
                error: "InvoiceGenerator Lambda: Tickets already locked or modified",
            }),
        }
    }

    // 3. GENERATE INVOICE NUMBER (atomic counter)
    const counterRes = await dynamo.send(
        new UpdateCommand({
            TableName: INVOICE_TABLE,
            Key: { pk: "INVOICE_NUMBER" },
            UpdateExpression: "ADD #val :inc",
            ExpressionAttributeNames: {
                "#val": "value",
            },
            ExpressionAttributeValues: {
                ":inc": 1,
            },
            ReturnValues: "UPDATED_NEW",
        }),
    )

    const invoiceNumberRaw = counterRes.Attributes.value
    const year = new Date().getFullYear().toString().slice(-2)
    const invoiceNumber = `${year}DT${String(invoiceNumberRaw).padStart(3, "0")}`

    // 4. AGGREGATE DATA
    const totalHours = tickets.reduce((sum, t) => sum + (t.hours || 0), 0)
    const totalAmount = tickets.reduce((sum, t) => sum + (t.amount || 0), 0)
    const customer = tickets[0].confirmedData.customerName
    const job = tickets[0].confirmedData.jobName

    // 5. GENERATE PDF (puppeteer)
    const htmlPath = path.join(process.cwd(), "index.html")
    let html = fs.readFileSync(htmlPath, "utf-8")

    const formatCurrency = (n) =>
        new Intl.NumberFormat("en-US", {
            style: "currency",
            currency: "USD",
        }).format(n)

    const rows = tickets
        .map((t) => {
            const d = t.confirmedData
            return `
        <tr>
            <td>${d.date}</td>
            <td>${d.ticketNumber}</td>
            <td>${d.customerName}</td>
            <td>${d.jobName}</td>
            <td>${formatCurrency(RATE)}</td>
            <td>${t.hours.toFixed(2)}</td>
            <td>${formatCurrency(t.amount)}</td>
        </tr>
    `
        })
        .join("")

    html = html
        .replaceAll("{{invoiceNumber}}", invoiceNumber)
        .replaceAll("{{invoiceDate}}", date)
        .replace("{{rows}}", rows)
        .replaceAll("{{totalHours}}", totalHours.toFixed(2))
        .replaceAll("{{totalAmount}}", formatCurrency(totalAmount))

    const browser = await puppeteer.launch({
        args: chromium.args,
        executablePath: await chromium.executablePath(),
        headless: chromium.headless,
    })

    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: "networkidle0" })
    const pdf = await page.pdf({ format: "A4" })
    await browser.close()

    // 6. UPLOAD TO S3
    const key = `invoice/${date}/${invoiceNumber}.pdf`

    await s3.send(
        new PutObjectCommand({
            Bucket: BUCKET,
            Key: key,
            Body: pdf,
            ContentType: "application/pdf",
            Metadata: {
                invoiceNumber,
                ticketIds: tickets.map((t) => t.ticketId).join(","),
            },
        }),
    )

    // 7. UPDATE TICKETS → GENERATED
    const updateTickets = tickets.map((t) =>
        dynamo.send(
            new UpdateCommand({
                TableName: TABLE,
                Key: { ticketId: t.ticketId },
                UpdateExpression:
                    "SET invoiceStatus = :generated, invoicePdfKey = :key",
                ConditionExpression: "invoiceStatus = :generating",
                ExpressionAttributeValues: {
                    ":generated": "generated",
                    ":generating": "generating",
                    ":key": key,
                },
            }),
        ),
    )
    await Promise.all(updateTickets)

    // 8. WRITE INVOICE RECORD
    await dynamo.send(
        new PutCommand({
            TableName: INVOICE_TABLE,
            Item: {
                pk: date,
                invoiceNumber,
                status: "generated",
                s3Key: key,
                ticketCount: tickets.length,
                ticketIds: tickets.map((t) => t.ticketId),
                ticketNumbers: tickets.map((t) => t.confirmedData.ticketNumber),
                customer,
                job,
                rate: RATE,
                totalHours,
                totalAmount,
            },
        }),
    )

    // 9. RESPONSE
    return {
        statusCode: 200,
        body: JSON.stringify({
            invoiceNumber,
            s3Key: key,
            ticketNumbers: tickets.map((t) => t.confirmedData.ticketNumber),
        }),
    }
}
