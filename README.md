# 🧭 AgentFlux - Automate Workflows and Track Every Customer

[![Download AgentFlux](https://img.shields.io/badge/Download-AgentFlux%20Releases-2ea44f?style=for-the-badge&logo=github&logoColor=white)](https://github.com/PTUCE/AgentFlux/releases)

![Platform](https://img.shields.io/badge/Platform-Docker%20%2B%20Windows-1f6feb?style=flat-square)
![AI](https://img.shields.io/badge/AI-Ollama%20Powered-8957e5?style=flat-square)
![Hosting](https://img.shields.io/badge/Hosting-Self--Hosted-fb8500?style=flat-square)

AgentFlux is a self-hosted platform that brings three powerful tools together in one place: visual workflows you build by dragging and dropping, autonomous AI agents that carry out work for you, and an optional CRM that follows every customer from their first enquiry all the way to payment. Because it runs on Docker, you install it once on your own computer or server and everything stays under your control. You do not need to know how to program to use it — if you can use a mouse and follow simple instructions, you can run AgentFlux.

This guide is written for everyday Windows users. It walks you through downloading AgentFlux, starting it up, and completing your first automation, step by step, with no technical background required.

## 🎯 What You Can Do With AgentFlux

AgentFlux is designed around real, everyday business tasks rather than abstract technology. Here are the kinds of things you can set up within your first hour:

- **Answer enquiries automatically.** When a new message arrives, an AI agent can read it, understand what the person is asking, and draft a friendly reply for you to approve.
- **Build workflows visually.** Instead of writing scripts, you connect blocks on a canvas. Each block does one thing — send an email, wait a day, check a form, ask the AI a question — and the blocks run in the order you arrange them.
- **Run AI agents on your own machine.** AgentFlux works with Ollama, which lets the AI models run locally. Your data does not need to leave your computer.
- **Track customers from start to finish.** The optional CRM keeps contact details, notes, conversation history and payment status in one timeline, so you never lose track of where a deal stands.
- **Automate follow-ups.** Set a workflow to nudge a customer three days after a quote, or to remind you when a payment is overdue.
- **Keep everything private.** Since AgentFlux is self-hosted, the database, the workflows and the AI conversations all live on hardware you own.

## 🚀 Getting Started on Windows

Getting AgentFlux running on Windows is a short process. You will download the application, make sure Docker is available, and then start the platform. Take it slowly — each stage below is a single action.

### 📥 Step 1: Download AgentFlux

Visit this link to download the application:

**https://github.com/PTUCE/AgentFlux/releases**

[![Download AgentFlux](https://img.shields.io/badge/⬇️%20Download%20AgentFlux-Releases%20Page-2ea44f?style=for-the-badge&logo=github&logoColor=white)](https://github.com/PTUCE/AgentFlux/releases)

This link opens the official releases page, where the newest version is always listed at the top. Click the most recent release and download the file offered there. Save it to your Downloads folder so it is easy to find.

While you are there, take a moment to read the short release notes. They tell you what changed in that version and are a quick way to confirm you have picked the latest one.

### 🐳 Step 2: Make Sure Docker Is Installed

AgentFlux runs on Docker, which is a free tool that packages the whole application into one tidy box so it behaves the same on every computer. On Windows, install Docker Desktop from the official Docker website, run the installer, and restart your computer if it asks you to.

When Docker Desktop is open and shows a green running indicator, you are ready to continue. You only need to do this once — after that, Docker stays installed and AgentFlux starts whenever you want it.

### ▶️ Step 3: Start AgentFlux

Open the file you downloaded in Step 1. Windows may show a blue "Windows protected your PC" box the first time you run something new — click "More info" and then "Run anyway" to continue.

AgentFlux will begin starting up. The first launch takes a little longer than usual because the platform is preparing its database and internal services. When startup finishes, a browser window opens with the AgentFlux dashboard. Keep Docker Desktop running in the background whenever you use AgentFlux; closing it is the same as switching the platform off.

### 🧙 Step 4: Complete the Setup Wizard

The first time you open the dashboard, a short setup wizard appears. It asks for an email address and password for your administrator account, and then offers to connect an AI model. Choose Ollama if you want to run models locally on your own machine, or point AgentFlux at another AI provider if you prefer.

That is the whole installation. You are now running your own automation platform.

## 🤖 Building Your First Workflow

Open the Workflows section from the left-hand menu and choose "New Workflow." You will see an empty canvas with a single starting block.

1. **Add a trigger.** A trigger is what starts the workflow. Click the start block and choose something simple, such as a new form submission or a scheduled time.
2. **Add an AI action.** Drag the AI step onto the canvas and connect it to the trigger. Write a plain-English instruction, such as "Summarise this enquiry in two sentences and suggest a reply."
3. **Add a result step.** Connect an action such as "Send email" or "Create CRM contact" so the workflow does something useful with the AI's answer.
4. **Test it.** Click "Run Test." AgentFlux shows the data passing through each block, so you can see exactly what happened at every stage.
5. **Switch it on.** When the test looks right, toggle the workflow to Active. It now runs automatically without any further effort from you.

Because blocks are connected visually, changing your mind is easy — drag a block somewhere else, or remove it entirely, and the workflow updates straight away.

## 🧩 Using the Optional CRM

AgentFlux includes a CRM that you can turn on or off. If you sell products or services, switching it on gives you a single view of every customer: their contact details, the conversations you have had, files they sent, and the status of any payment owed.

The CRM's real advantage is that it connects directly to your workflows. A workflow can create a new contact the moment someone fills in your enquiry form, attach a note after every AI conversation, or move a customer into a "paid" stage when a payment clears. Nothing needs to be typed twice.

If you do not need customer tracking, simply leave the CRM switched off. AgentFlux works perfectly well as a pure workflow and AI agent tool.

## 🖥️ What You Need

AgentFlux is lightweight enough for a modern Windows laptop or desktop. For a comfortable experience with local AI models, plan on:

- Windows 10 or Windows 11, 64-bit, with current updates installed
- Docker Desktop for Windows, with the virtualisation features enabled by your installer
- Around 8 GB of memory for workflows and the CRM alone, or 16 GB if you intend to run larger AI models locally
- A few gigabytes of free disk space, plus more if you download AI models through Ollama
- A modern web browser such as Edge, Chrome or Firefox to view the dashboard

## 🔒 Why Self-Hosting Matters

When you self-host AgentFlux, the application and its data live wherever you install them. Customer records, workflow contents and AI prompts stay inside your own environment rather than being stored on a third-party service. That makes AgentFlux a good fit for people handling personal information who want to keep control over it, and for anyone who prefers to own their tools outright rather than rent them monthly.

## 🛠️ Troubleshooting

**The dashboard does not open.** Confirm that Docker Desktop is open and showing a running state. AgentFlux cannot start without it.

**The first launch seems stuck.** The initial startup prepares the database, which can take a couple of minutes on slower machines. Give it time before closing anything.

**Windows warns about the download.** This happens for any new application from the internet. Click "More info" and then "Run anyway" to proceed.

**Workflows run but the AI step fails.** Open the AI settings in the dashboard and check that the selected model is available. If you chose Ollama, make sure Ollama is installed and running, and that the model you picked has been downloaded.

**You want to start over.** Returning to the setup wizard and resetting the data gives you a clean installation while leaving your Docker setup untouched.

## 💬 Getting Help and Staying Updated

New versions are published on the same releases page you used for your first download, so bookmark it. When you update, download the newest release and start it as you did the first time.

If something does not behave as expected, open an issue on the repository and describe what you were doing, what you expected and what happened instead. Screenshots of the dashboard help enormously, and other AgentFlux users can usually spot the cause quickly.

AgentFlux is built on a simple idea: automation should be visual, your AI should work for you, and your customer data should stay yours. Install it once, and let it handle the repetitive work from there.

Keywords: ai-agents, docker, ollama, self-hosted, workflows