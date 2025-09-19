require('dotenv').config()
const fetch = require('node-fetch')
const CSVtoJSON = require("csvtojson")
const JSONtoCSV = require('json2csv').parse
const FileStream = require('fs')
const {stdin,stdout} = require("process")
const { get } = require('http')


const TERMINATION_REASON = 'CUSTOMER_TERMINATION'
const APPLICATION_VERSION_CODE = 1
const APPLICATION_VERSION_NAME = 'Alpha 0.1.0'
const APPLICATION_USER_AGENT = 'advanced-deprovisioning-tool'
// Validate required environment variables
const requiredEnvVars = ['API_BEARER_TOKEN']
const missingVars = requiredEnvVars.filter(varName => !process.env[varName])

if (missingVars.length > 0) {
    console.error('❌ Missing required environment variables:')
    missingVars.forEach(varName => console.error(`   - ${varName}`))
    console.error('\nPlease check your .env file and ensure all required variables are set.')
    console.error('See env.example for reference.')
    process.exit(1)
}

const USER_BEARER_TOKEN = process.env.USER_BEARER_TOKEN
const API_BASE_URL = process.env.API_BASE_URL || 'https://api.example.com'
const UNIT_OF_WORK_API_URL = process.env.UNIT_OF_WORK_API_URL || 'https://api.example.com/v1/uows'
const TENANT_ID = process.env.TENANT_ID || 'example-tenant'
const USER_ID = process.env.USER_ID || 'example.user'
// const CSV_DOCUMENT_PATH = 'testInputData/example_terminations.csv'
const CSV_DOCUMENT_DIR = './testInputData/'
const OUTPUT_DATA_DIR = './outputData/'
// *v* Only for testing purposes *v*
const TESTING_JOB_CODE = "example-job-code-12345"
const servicesArray = []

let servicesIds = []
let validationBodyContainer = []
let terminationBodyContainer = []
let iterations = 0
let servicesForTermination = []
let servicesValidForDeprovision = []
let allServicesStatusAfterValidation = []
let unitOfWorkId = null
let filesForTermination = []


function roundUp(numberToRound, decimalPrecision) {
    decimalPrecision = Math.pow(10, decimalPrecision)
    return Math.ceil(numberToRound * decimalPrecision) / decimalPrecision
}

async function showApplicationAndVersion()
{
    stdout.write('Service Termination Tool\n')
    stdout.write('Application Version: ' + APPLICATION_VERSION_NAME + '\n')
}

async function importServicesFromCsv(csvDocumentToParse){
    const csvImportData = await CSVtoJSON().fromFile(csvDocumentToParse)

    csvImportData.forEach(serviceElement => {
        let {id:service_id} = serviceElement
        servicesForTermination.push(service_id)
    });
}

async function processInputData(serviceDataForProcessing,isValidation) {
    let dataProcessingSequence = 0

    iterations = roundUp((serviceDataForProcessing.length), 0)

    for (let iterationIndex = 0; iterationIndex < serviceDataForProcessing.length; iterationIndex = iterationIndex + 50) {
        let sectionOfServices = serviceDataForProcessing.slice(iterationIndex, (iterationIndex + 50))

        let perJobJsonBody = []
        let perJobJsonBodyArray = {}
        let jsonDataKey = 'data'
        perJobJsonBodyArray[jsonDataKey] = []

        // Minimal Data Option
        sectionOfServices.forEach(service => {
            perJobJsonBody.push({
                "id": service,
                "reason": TERMINATION_REASON
            })
        })

        for (i = 0; i < perJobJsonBody.length; i++) {
            perJobJsonBodyArray[jsonDataKey] = perJobJsonBody
        }

        if(isValidation){
            validationBodyContainer[dataProcessingSequence] = perJobJsonBodyArray
        }else{
            terminationBodyContainer[dataProcessingSequence] = perJobJsonBodyArray
        }
        dataProcessingSequence++
    }
}

async function sleep(milliseconds) {
    let timeStart = new Date().getTime();
    while (true) {
        let elapsedTime = new Date().getTime() - timeStart;
        if (elapsedTime > milliseconds) {
            break;
        }
    }
}

function setApiUrl(jobID) {
    return `${API_BASE_URL}/oss/v1/jobs/${jobID}?expand=true`
}


// TODO: Complete the implementation of the below function to take in information from a user and then create a UnitOfWorkId
async function getUnitOfWorkID(unitOfWorkTicketNumber) {

    // UNIT_OF_WORK_API_URL is now defined as a constant at the top

    let unitOfWorkRequestBody = {}
    if (typeof unitOfWorkTicketNumber === 'string')
    {
        unitOfWorkRequestBody = {
            "tenantId": TENANT_ID,
            "userId": USER_ID,
            "appId": "portal/front-end",
            "ticketField": unitOfWorkTicketNumber,
            "noTicket": false
        }
    }else{
        unitOfWorkRequestBody = {
            "tenantId": TENANT_ID,
            "userId": USER_ID,
            "appId": "portal/front-end",
            "noTicket": true
        }
    }

    let unitOfWorkHeaders = {
        "User-Agent": APPLICATION_USER_AGENT,
        "accept": "application/json",
        "Content-Type": "application/json",
        "Connection": "keep-alive",
        "Authorization": `Bearer ${process.env.API_BEARER_TOKEN}`
    }

    let unitOfWorkRequestOptions = {
        method: "POST",
        body: JSON.stringify(unitOfWorkRequestBody),
        headers: unitOfWorkHeaders
    }

    const UNIT_OF_WORK_API_RESPONSE = await fetch(UNIT_OF_WORK_API_URL, unitOfWorkRequestOptions)
    let {
        data: {
            id,
            userId,
            token
        }
    } = await UNIT_OF_WORK_API_RESPONSE.json()

    return token
}

function checkTaskCompletion(tasks) {
    let pend = 0
    let comp = 0
    for (let i = 0; i < tasks.length; i++) {
        if (tasks[i]["status"] == 'PENDING') {
            pend++
        } else if (tasks[i]["status"] == 'COMPLETE') {
            comp++
        }
    }
    return {
        pend,
        comp
    }
}

async function checkJobComplete(job) {
    if (job["status"] == 'PENDING') {
        temp = checkTaskCompletion(job["tasks"])
        pending = temp["pend"]
        completed = temp["comp"]
        return {
            status: false,
            Pending: pending,
            Completed: completed
        }
    } else {
        temp = checkTaskCompletion(job["tasks"])
        pending = temp["pend"]
        completed = temp["comp"]
        // console.log('The job ' + job['id'] + ' completed with status ' + job['status'])
        return {
            status: true,
            Pending: pending,
            Completed: completed
        }
    }
}


/**
 * This function will take in the JSON API body and then process a single termination job
 * A single termination job can have a max of 50 services based on the current function
 * for generating the JSON bodies.
 * ! This needs to be reworked to use fetch instead of axios
 * @param {JSON API Body} termBody 
 * @returns 
 */
 async function checkTerminationValidation(serviceTerminationBody,unitOfWorkId) {
    
    const SERVICE_DEPROVISION_VALIDATION_API_URL = `${API_BASE_URL}/oss/v1/services/deprovision/validation`
    let numberOfServicesNotReadyForDeprovisioning = 0

    if ( typeof unitOfWorkId !== "string" && typeof serviceTerminationBody !== "object") {
        console.log("You are missing something checkTerminationValidation can not proceed")
        return
    }

    let deprovisionHeadersList = {
        "User-Agent": APPLICATION_USER_AGENT,
        "accept": "application/json",
        "Content-Type": "application/json",
        "Connection": "keep-alive",
        "Authorization": `Bearer ${process.env.API_BEARER_TOKEN}`,
        "UnitOfWorkId": unitOfWorkId
    }

    let termReqOpt = {
        method: "POST",
        body: JSON.stringify(serviceTerminationBody),
        headers: deprovisionHeadersList
    }
    const API_RESPONSE = await fetch(SERVICE_DEPROVISION_VALIDATION_API_URL, termReqOpt)
    let {
        data: terminationDataBody
    } = serviceTerminationBody

    const RESPONSE_JSON = await API_RESPONSE.json()
    const ERROR_FREE_RESPONSE = {
        message: 'No Error',
        code: 'no.error'
    }
    for (let numberOfServicesValidated = 0; numberOfServicesValidated < terminationDataBody.length; numberOfServicesValidated++) {
        let {
            id: serviceFromOriginalData
        } = terminationDataBody[numberOfServicesValidated]
        let {
            data: {
                data
            }
        } = RESPONSE_JSON
        let {
            id: serviceFromResponse,
            messages: {
                errors: [itemOne = ERROR_FREE_RESPONSE]
            }
        } = data[numberOfServicesValidated]
        let {code} = itemOne
        if (serviceFromOriginalData == serviceFromResponse && code == "no.error")
        {
            servicesValidForDeprovision.push(serviceFromResponse)
            allServicesStatusAfterValidation.push({
                "Service ID": serviceFromResponse,
                "Status": "Passed Validation",
                "Reason": code,
                "Job ID": "",
                "Job Status": ""
            })
        } else if (serviceFromOriginalData == serviceFromResponse && code != 'no.error') 
        {   
            allServicesStatusAfterValidation.push({
                "Service ID": serviceFromResponse,
                "Status": "Failed Validation",
                "Reason": code,
                "Job ID": "",
                "Job Status": ""
            })
            numberOfServicesNotReadyForDeprovisioning++
        } else if (serviceFromOriginalData != serviceFromResponse)
        {
            console.log("The service validated does not match")
        }
    }
}

async function requestTerminationJob(serviceTerminationBody,unitOfWorkId) {
    const SERVICE_DEPROVISION_API_URL = `${API_BASE_URL}/oss/v1/services/deprovision`
    if ( typeof unitOfWorkId !== "string" ) {
        console.log("Unit of Work ID is required to proceed")
        return
    }

    let deprovisionHeadersList = {
        "User-Agent": APPLICATION_USER_AGENT,
        "accept": "application/json",
        "Content-Type": "application/json",
        "Connection": "keep-alive",
        "Authorization": `Bearer ${process.env.API_BEARER_TOKEN}`,
        "UnitOfWorkId": unitOfWorkId
    }

    let termReqOpt = {
        method: "POST",
        body: JSON.stringify(serviceTerminationBody),
        headers: deprovisionHeadersList
    }
    const API_RESPONSE = await fetch(SERVICE_DEPROVISION_API_URL, termReqOpt)
    const API_RESPONSE_JSON = await API_RESPONSE.json()
    // console.log(JSON.stringify(API_RESPONSE_JSON))
    return API_RESPONSE_JSON
}

async function getJobStatus(jobOptions) {

    const JOB_STATUS_API_URL = `${API_BASE_URL}/oss/v1/jobs/${jobOptions}?expand=true`
    let jobHeadList = {
        "Accept": "*/*",
        "User-Agent": APPLICATION_USER_AGENT,
        "Authorization": `Bearer ${process.env.API_BEARER_TOKEN}`
    }

    let jobReqOpt = {
        method: "GET",
        headers: jobHeadList,
    }

    let response = await fetch(JOB_STATUS_API_URL, jobReqOpt)
    let responseJson = await response.json()
    const {
        data
    } = responseJson
    return await checkJobComplete(data)
}

async function multiStepTerminationValidation(allBodies,uowId)
{
    console.time("Multi-Step Validation")
    let numberOfJobIterations = 0
    for (const body in allBodies) {
        if(numberOfJobIterations!=0)
        {
            stdout.cursorTo(0)
            stdout.moveCursor(0,-3)
            stdout.clearScreenDown()
        }
        if(numberOfJobIterations==0) numberOfJobIterations=1
        await checkTerminationValidation(allBodies[body],uowId)
        stdout.write("\n\nCompleted validation Job number: " + numberOfJobIterations + "\n")
        numberOfJobIterations++
    }
    console.timeEnd("Multi-Step Validation")
}

async function multiStepTermination(allBodies,uowId) {
    console.time("Multi-Step Termination")
    for (const body in allBodies) {
        console.time("SingleJob")
        let currentJobNumber = Number(body) + 1
        let totalJobs = allBodies.length
        const {
                data: {
                    job,
                    href
                }
        } = await requestTerminationJob(allBodies[body],uowId)
        // TODO: Migrate the console.log functions to stdout functions to allow for each job to be presented as a single constant flow of information.
        // TODO: This will allow a single block to be updated rather than a new block created for every itteration.
        stdout.write("\n\nCurrent Pending Job: " + job + "\n")
        let status = false
        let numberOfJobIterations = 0
        while (status == false) {          
            const {
                status,
                Pending,
                Completed
            } = await getJobStatus(job)

            if(numberOfJobIterations!=0)
            {
                stdout.cursorTo(0)
                stdout.moveCursor(0,-5)
                stdout.clearScreenDown()
            }
            
            if(numberOfJobIterations==0) numberOfJobIterations=1

            const totalNumberOfServices = pending + completed
            stdout.write("\nJob Number: " + currentJobNumber + " of " + totalJobs + "\nJob ID: " + job + "\nIteration: " + numberOfJobIterations)
            if (status == false) stdout.write("\nCurrent Status: Pending Job Completion\nCurrently Pending " + Pending + " of " + totalNumberOfServices)
            if (status == true) {
                stdout.write("\nCurrent Status: Job " + currentJobNumber + " Complete")
                break
            }
            await sleep(30000)
            numberOfJobIterations++
        }
        stdout.write("\n")
        console.timeEnd("SingleJob")
    }
    console.timeEnd("Multi-Step Termination")
}

async function writeOutputFile(outputFileName)
{
    const csvToReturnToUser = JSONtoCSV(allServicesStatusAfterValidation, { fields: ["Service ID", "Status", "Reason","Job ID","Job Status" ] })
    FileStream.writeFileSync(outputFileName,csvToReturnToUser)
}

async function showAllFilesInDirectory()
{
    try {
        const FILES = FileStream.readdirSync(CSV_DOCUMENT_DIR)

        for(let file in FILES)
        {
            filesForTermination.push(FILES[file])
        }
    }catch (err)
    {
        console.error(err)
    }
}

// TODO: Implement a way to get input from a user, This will need to work for both a web UI and terminal interface for testing
// process.stdout.write("Please enter a Salesforce case number or JIRA ticket number: ")
// let userTicketInput = rl.question()
async function main(){
    await showApplicationAndVersion()
    await showAllFilesInDirectory()
    for (fileName in filesForTermination){
        //* Reset arrays for each new file operation
        validationBodyContainer = []
        terminationBodyContainer = []
        servicesForTermination = []
        servicesValidForDeprovision = []

        console.log("starting Job " + filesForTermination[fileName])
        const time = new Date().toISOString().replace(/[-:.]/g,"")
        const JOB_OUTPUT_FILE_NAME = "./output"+time+".csv"
        unitOfWorkId = await getUnitOfWorkID("EXAMPLE-TICKET-123")
        console.log("The Unit of Work ID for this job is: " + unitOfWorkId)
        await importServicesFromCsv(CSV_DOCUMENT_DIR + filesForTermination[fileName])
        await processInputData(servicesForTermination,true)
        await multiStepTerminationValidation(validationBodyContainer, unitOfWorkId)
        await writeOutputFile(OUTPUT_DATA_DIR + JOB_OUTPUT_FILE_NAME)
        if (servicesValidForDeprovision.length<=0){
            console.log("No services valid for termination, Exiting Application")
            continue
        }
        // return
        await processInputData(servicesValidForDeprovision,false)
        await multiStepTermination(terminationBodyContainer, unitOfWorkId)
    }
    console.log("All files investigated!")
}

main()
